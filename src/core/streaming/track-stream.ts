import { type ContainerKind, createDemuxer, detectContainer } from './demuxer';
import { mp3DecoderDelay } from './mp3-decoder-delay';
import { StreamingResampler } from './resampler';
import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';
import { decodePcmPacket } from './wav-demuxer';

export class AudioHttpError extends Error {
  constructor(readonly status: number) {
    super(`Audio HTTP ${status}`);
  }
}

export class UnsupportedStreamError extends Error {
  readonly permanent = true;
}

export class StreamStallError extends Error {
  constructor(message = 'Stream stalled') {
    super(message);
  }
}

export function isRetryableStreamError(error: unknown): boolean {
  if (error instanceof AudioHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof UnsupportedStreamError) return false;
  return (
    error instanceof TypeError ||
    error instanceof StreamStallError ||
    (error instanceof DOMException && error.name === 'TimeoutError')
  );
}

export interface TrackStreamCallbacks {
  onFormat: (format: AudioFormat) => void;
  onPcm: (channels: Float32Array[], frames: number) => void;
  onProgress: (bufferedSeconds: number) => void;
  onEnd: () => void;
  onError: (error: unknown) => void;
  /** Current number of frames already queued in the AudioWorklet for this track. */
  getQueuedFrames: () => number;
}

const STARTUP_STALL_MS = 4000;
const STREAM_STALL_MS = 12000;
const PRELOAD_BUFFER_SECONDS = 2.5;
const HIGH_WATER_SECONDS = 6;
const LOW_WATER_SECONDS = 2.5;
const MAX_LOCAL_CACHE_BYTES = 24 * 1024 * 1024;
/** Upper bound on unread raw bytes buffered ahead of the decoder when caching is disabled. */
const MAX_UNCACHED_AHEAD_BYTES = 2 * 1024 * 1024;
/** Minimum buffered seconds ahead of a seek target before using the short cached-seek cushion. */
const CACHED_SEEK_MIN_AHEAD_SECONDS = 1.5;
/** Consecutive reconnects without progress before a mid-track network failure is final. */
const MAX_RESUMES = 3;
const RESUME_DELAY = 400;

/** Progress of one download loop across reconnects. */
interface DownloadState {
  readonly startOffset: number;
  /** Absolute byte offset of the next byte the downloader expects. */
  position: number;
  /** Set when a failure came from the network rather than from decoding. */
  transportError?: unknown;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function sliceChannels(channels: Float32Array[], start: number, end: number): Float32Array[] {
  return channels.map((ch) => ch.slice(start, end));
}

function extractAudioData(data: AudioData): Float32Array[] {
  const channels = data.numberOfChannels;
  const frames = data.numberOfFrames;
  const out: Float32Array[] = [];
  if (frames === 0) {
    for (let c = 0; c < channels; c++) out.push(new Float32Array(0));
    return out;
  }
  try {
    for (let c = 0; c < channels; c++) {
      const plane = new Float32Array(frames);
      data.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      out.push(plane);
    }
    return out;
  } catch {
    const interleaved = new Float32Array(frames * channels);
    data.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
    for (let c = 0; c < channels; c++) {
      const plane = new Float32Array(frames);
      for (let f = 0; f < frames; f++) plane[f] = interleaved[f * channels + c];
      out.push(plane);
    }
    return out;
  }
}

/**
 * Progressive single-track streaming pipeline:
 * fetch (single stream + Range seek) -> Demuxer -> PCM / WebCodecs AudioDecoder ->
 * priming/padding trimmer -> continuous resampler -> prebuffer / AudioWorklet push.
 *
 * Never downloads an entire file before starting playback, never uses a hard
 * wall-clock timeout on healthy downloads, and pauses reading via backpressure
 * when sufficient audio is buffered ahead.
 */
export interface SeekResult {
  readonly time: number;
  readonly cached: boolean;
}

export class TrackStream {
  readonly url: string;
  private readonly targetSampleRate: number;
  private callbacks: TrackStreamCallbacks;

  private mode: 'active' | 'preload';
  private readonly foreground: boolean;
  private pausedByUser = false;
  private aborted = false;
  private finished = false;
  private failed = false;
  private started = false;
  private streamGen = 0;
  private downloadGen = 0;

  private downloadController?: AbortController;
  private decodeController?: AbortController;
  private container?: ContainerKind;
  /** Leading decoder output samples that precede sample 0 after every decoder reset. */
  private decoderDelay = 0;
  private decoderConfigVerified = false;
  private demuxer: StreamDemuxer | null = null;
  private decoder: AudioDecoder | null = null;
  private resampler: StreamingResampler | null = null;
  private format: AudioFormat | null = null;

  private contentLength?: number;
  private contentType = '';
  /** Final CDN URL after an initial HTTP redirect, reused for Range requests to skip 302s. */
  private resolvedUrl?: string;
  /**
   * Byte-range support: `undefined` until a response settles it. Many CDNs answer
   * Range requests without advertising `Accept-Ranges` on a plain GET, so an unknown
   * server is probed with Range on the first seek or reconnect rather than assumed not
   * to support it (which would re-download the file from byte 0 each time).
   */
  private acceptRanges?: boolean;
  private cacheEnabled = true;
  private cacheChunks: Uint8Array[] = [];
  private cacheStartOffset = 0;
  private cacheEndOffset = 0;
  private cacheComplete = false;
  private downloadError?: unknown;
  private decodeOffset = 0;

  private prebuffer: Float32Array[][] = [];
  private prebufferedFrames = 0;
  private decodeWakeResolver: (() => void) | null = null;
  private downloadWakeResolver: (() => void) | null = null;
  private dataWakeResolver: (() => void) | null = null;

  private decodedSourceFrames = 0;
  private emittedOutputFrames = 0;
  private trimStartRemaining = 0;
  private trimEndWindow: Float32Array[][] = [];
  private trimEndWindowFrames = 0;
  private hasProducedAudio = false;
  private exactDurationConfirmed = false;
  private syncedDemuxerFormat: AudioFormat | null = null;
  private readyResolve!: () => void;
  private readyReject!: (error: unknown) => void;
  readonly ready: Promise<void>;

  constructor(
    url: string,
    targetSampleRate: number,
    mode: 'active' | 'preload',
    callbacks: TrackStreamCallbacks,
    foreground = mode === 'active',
  ) {
    this.url = url;
    this.targetSampleRate = targetSampleRate;
    this.mode = mode;
    this.foreground = foreground;
    this.callbacks = callbacks;
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Prevent unhandled rejection if caller only checks via error callback or later awaits.
    this.ready.catch(() => {});
  }

  get audioFormat(): AudioFormat | null {
    return this.format;
  }

  get isReady(): boolean {
    return this.hasProducedAudio;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get hasPrebufferedAudio(): boolean {
    return this.prebufferedFrames > 0;
  }

  get isFailed(): boolean {
    return this.failed;
  }

  get bufferedSeconds(): number {
    const decoded = this.format ? this.decodedSourceFrames / this.format.sampleRate : 0;
    return Math.max(decoded, this.downloadedSeconds());
  }

  private downloadedSeconds(): number {
    const fmt = this.format;
    if (!fmt?.duration || fmt.duration <= 0) return 0;
    if (this.cacheEnabled && this.cacheComplete) return fmt.duration;
    if (this.cacheEnabled && this.contentLength && this.contentLength > 0) {
      return Math.min(fmt.duration, (this.cacheEndOffset / this.contentLength) * fmt.duration);
    }
    return 0;
  }

  start(): void {
    if (this.started || this.aborted) return;
    this.started = true;
    void this.runDownload(++this.downloadGen, 0);
    void this.runDecode(++this.streamGen, null);
  }

  setCallbacks(callbacks: TrackStreamCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Promote a preloading stream into active worklet output: flushes any
   * prebuffered PCM immediately, notifies end if already complete, and wakes
   * the network reader to continue streaming progressively.
   */
  activate(): void {
    if (this.mode === 'active') {
      this.wake();
      return;
    }
    this.mode = 'active';
    this.pausedByUser = false;
    while (this.prebuffer.length > 0) {
      const chunk = this.prebuffer.shift();
      if (!chunk) break;
      const frames = chunk[0]?.length ?? 0;
      this.prebufferedFrames -= frames;
      if (frames > 0) this.callbacks.onPcm(chunk, frames);
    }
    this.prebufferedFrames = 0;
    if (this.finished) {
      this.callbacks.onEnd();
    } else {
      this.wake();
    }
  }

  /** Pause reading when the user pauses playback, keeping already-buffered PCM intact. */
  setPaused(paused: boolean): void {
    this.pausedByUser = paused;
    if (!paused) this.wake();
  }

  /** Wake backpressure waits (called when the worklet drains below low-water mark). */
  wake(): void {
    this.wakeDecode();
    this.wakeDownload();
  }

  private wakeDecode(): void {
    if (this.decodeWakeResolver) {
      const resolve = this.decodeWakeResolver;
      this.decodeWakeResolver = null;
      resolve();
    }
  }

  private wakeDownload(): void {
    if (this.downloadWakeResolver) {
      const resolve = this.downloadWakeResolver;
      this.downloadWakeResolver = null;
      resolve();
    }
  }

  private wakeData(): void {
    if (this.dataWakeResolver) {
      const resolve = this.dataWakeResolver;
      this.dataWakeResolver = null;
      resolve();
    }
  }

  private wakeAll(): void {
    this.wakeDecode();
    this.wakeDownload();
    this.wakeData();
  }

  /**
   * Seek to a target time in seconds. Replays instantly from the in-memory raw byte
   * cache whenever possible, or issues an HTTP Range request when jumping past the
   * downloaded prefix.
   */
  seek(targetSeconds: number): SeekResult | null {
    const fmt = this.format;
    const demuxer = this.demuxer;
    if (!fmt || !demuxer || this.aborted) return null;
    const plan = demuxer.seekPlan(targetSeconds, this.contentLength);
    if (!plan) return null;

    const gen = ++this.streamGen;
    this.abortDecodeController();
    this.closeDecoder();
    this.resampler?.reset();
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.trimEndWindow = [];
    this.trimEndWindowFrames = 0;
    this.finished = false;
    this.failed = false;

    const actualStartSample = Math.max(0, plan.targetSample);
    this.trimStartRemaining =
      Math.max(0, plan.targetSample - plan.streamSample) + this.decoderDelay;
    this.decodedSourceFrames = actualStartSample;
    this.emittedOutputFrames = Math.round(
      (actualStartSample * this.targetSampleRate) / fmt.sampleRate,
    );
    demuxer.resetForSeek(plan);

    const isEof = this.contentLength !== undefined && plan.byteOffset >= this.contentLength;
    const canUsePrefix =
      !isEof &&
      this.cacheEnabled &&
      plan.byteOffset >= this.cacheStartOffset &&
      (plan.byteOffset < this.cacheEndOffset ||
        this.cacheComplete ||
        (this.acceptRanges === false && this.cacheStartOffset === 0));
    const aheadBytes = Math.max(0, this.cacheEndOffset - plan.byteOffset);
    const overshootSeconds = Math.max(0, (plan.targetSample - plan.streamSample) / fmt.sampleRate);
    const minAheadBytes =
      this.contentLength && fmt.duration && fmt.duration > 0
        ? (this.contentLength / fmt.duration) * (overshootSeconds + CACHED_SEEK_MIN_AHEAD_SECONDS)
        : Number.POSITIVE_INFINITY;
    const cached = isEof || (canUsePrefix && (this.cacheComplete || aheadBytes >= minAheadBytes));

    if (!isEof && !canUsePrefix) {
      this.stopDownload();
      // Keep caching enabled for files within the budget so subsequent seeks in the new
      // region hit memory instead of issuing repeated Range requests.
      this.cacheEnabled =
        this.contentLength === undefined || this.contentLength <= MAX_LOCAL_CACHE_BYTES;
      this.cacheChunks = [];
      this.cacheStartOffset = plan.byteOffset;
      this.cacheEndOffset = plan.byteOffset;
      this.cacheComplete = false;
      this.downloadError = undefined;
    }

    this.decodeOffset = plan.byteOffset;
    this.wakeAll();

    // Always start after the current turn so AlbumAudio can update workletId and
    // reset the worklet before an immediate EOF seek can invoke onEnd().
    queueMicrotask(() => {
      if (this.aborted || gen !== this.streamGen) return;
      if (!isEof) {
        if (!canUsePrefix) {
          void this.runDownload(++this.downloadGen, plan.byteOffset);
        } else if (this.downloadError !== undefined && !this.cacheComplete) {
          this.downloadError = undefined;
          void this.runDownload(++this.downloadGen, this.cacheEndOffset);
        }
      }
      void this.runDecode(gen, plan);
    });
    return { time: actualStartSample / fmt.sampleRate, cached };
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    ++this.streamGen;
    this.stopDownload();
    this.abortDecodeController();
    this.closeDecoder();
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.cacheEnabled = false;
    this.cacheChunks = [];
    this.cacheStartOffset = 0;
    this.cacheEndOffset = 0;
    if (!this.hasProducedAudio) {
      this.readyReject(new DOMException('Aborted', 'AbortError'));
    }
    this.wakeAll();
  }

  private stopDownload(): void {
    ++this.downloadGen;
    if (this.downloadController) {
      this.downloadController.abort();
      this.downloadController = undefined;
    }
    this.wakeDownload();
    this.wakeData();
  }

  private abortDecodeController(): void {
    if (this.decodeController) {
      this.decodeController.abort();
      this.decodeController = undefined;
    }
    this.wakeDecode();
    this.wakeData();
  }

  private closeDecoder(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        /* Already closed. */
      }
      this.decoder = null;
    }
  }

  private needsDecodeBackpressure(): boolean {
    if (this.aborted) return false;
    if (this.mode === 'preload') {
      return this.prebufferedFrames >= Math.ceil(PRELOAD_BUFFER_SECONDS * this.targetSampleRate);
    }
    if (this.pausedByUser && this.hasProducedAudio) return true;
    const queued = this.callbacks.getQueuedFrames();
    return queued >= Math.ceil(HIGH_WATER_SECONDS * this.targetSampleRate);
  }

  private needsDownloadBackpressure(): boolean {
    if (this.aborted) return false;
    if (this.mode === 'preload') {
      return this.prebufferedFrames >= Math.ceil(PRELOAD_BUFFER_SECONDS * this.targetSampleRate);
    }
    if (this.pausedByUser && this.hasProducedAudio) return true;
    // Small/medium files download freely into the local byte cache so the progress bar
    // fills smoothly and subsequent seeks hit RAM with zero CDN round-trips.
    if (this.cacheEnabled) return false;
    const unreadBytes = this.cacheEndOffset - this.decodeOffset;
    if (unreadBytes >= MAX_UNCACHED_AHEAD_BYTES) return true;
    const queued = this.callbacks.getQueuedFrames();
    return queued >= Math.ceil(HIGH_WATER_SECONDS * this.targetSampleRate) && unreadBytes > 0;
  }

  private async waitDecodeBackpressure(gen: number): Promise<void> {
    while (!this.aborted && gen === this.streamGen && this.needsDecodeBackpressure()) {
      await new Promise<void>((resolve) => {
        this.decodeWakeResolver = resolve;
      });
    }
  }

  private async waitDownloadBackpressure(dGen: number): Promise<void> {
    while (!this.aborted && dGen === this.downloadGen && this.needsDownloadBackpressure()) {
      await new Promise<void>((resolve) => {
        this.downloadWakeResolver = resolve;
      });
    }
  }

  private async waitForData(gen: number, offset: number): Promise<void> {
    while (
      !this.aborted &&
      gen === this.streamGen &&
      offset >= this.cacheEndOffset &&
      !this.cacheComplete &&
      this.downloadError === undefined
    ) {
      await new Promise<void>((resolve) => {
        this.dataWakeResolver = resolve;
      });
    }
  }

  private appendCacheChunk(chunk: Uint8Array): void {
    this.cacheChunks.push(chunk.slice());
    this.cacheEndOffset += chunk.byteLength;
    if (this.cacheEnabled && this.cacheEndOffset - this.cacheStartOffset > MAX_LOCAL_CACHE_BYTES) {
      this.cacheEnabled = false;
      this.evictConsumedChunks();
    }
  }

  private evictConsumedChunks(): void {
    if (this.cacheEnabled) return;
    while (
      this.cacheChunks.length > 0 &&
      this.cacheStartOffset + this.cacheChunks[0].byteLength <= this.decodeOffset
    ) {
      const dropped = this.cacheChunks.shift();
      if (!dropped) break;
      this.cacheStartOffset += dropped.byteLength;
    }
  }

  /** Called by AlbumAudio on worklet status updates to resume streaming below low-water mark. */
  notifyQueuedFrames(queuedFrames: number): void {
    if (
      this.mode === 'active' &&
      !this.pausedByUser &&
      queuedFrames <= Math.ceil(LOW_WATER_SECONDS * this.targetSampleRate)
    ) {
      this.wake();
    }
  }

  private async fetchWithStallTimeout(
    url: string,
    init: RequestInit,
    controller: AbortController,
    timeoutMs: number,
  ): Promise<Response> {
    let timer: number | undefined;
    let timedOut = false;
    let settled = false;
    const stallController = new AbortController();
    const onAbort = () => stallController.abort(controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) stallController.abort(controller.signal.reason);

    timer = window.setTimeout(() => {
      timedOut = true;
      stallController.abort(new StreamStallError('Audio header stall'));
    }, timeoutMs);

    try {
      const response = await fetch(url, { ...init, signal: stallController.signal });
      if (!response.ok) throw new AudioHttpError(response.status);
      settled = true;
      return response;
    } catch (error) {
      if (timedOut) throw new StreamStallError('Audio header stall');
      throw error;
    } finally {
      clearTimeout(timer);
      if (!settled) controller.signal.removeEventListener('abort', onAbort);
    }
  }

  private async fetchWithFallback(
    init: RequestInit,
    controller: AbortController,
    timeoutMs: number,
    useResolved: boolean,
  ): Promise<Response> {
    if (useResolved && this.resolvedUrl) {
      try {
        return await this.fetchWithStallTimeout(this.resolvedUrl, init, controller, timeoutMs);
      } catch (error) {
        if (
          this.aborted ||
          controller.signal.aborted ||
          !(
            error instanceof TypeError ||
            (error instanceof AudioHttpError &&
              (error.status === 401 ||
                error.status === 403 ||
                error.status === 404 ||
                error.status === 410))
          )
        ) {
          throw error;
        }
        // Signed CDN URL expired or blocked cross-origin Range; fall back to the original URL.
        this.resolvedUrl = undefined;
      }
    }
    const response = await this.fetchWithStallTimeout(this.url, init, controller, timeoutMs);
    if (response.url && /^https?:/i.test(response.url) && response.url !== this.url) {
      this.resolvedUrl = response.url;
    }
    return response;
  }

  private async readResponseBytesWithStallTimeout(
    response: Response,
    controller: AbortController,
    timeoutMs: number,
  ): Promise<Uint8Array> {
    if (!response.body?.getReader) {
      let timer: number | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return new Uint8Array(
          await Promise.race([
            response.arrayBuffer(),
            new Promise<never>((_, reject) => {
              timer = window.setTimeout(() => {
                const err = new StreamStallError('Audio stream stalled');
                controller.abort(err);
                reject(err);
              }, timeoutMs);
              onAbort = () =>
                reject(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
              if (controller.signal.aborted) {
                onAbort();
              } else {
                controller.signal.addEventListener('abort', onAbort, { once: true });
              }
            }),
          ]),
        );
      } finally {
        clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
    }

    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();

    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const { done, value } = await this.readChunkWithStallTimeout(reader, timeoutMs);
        if (done) break;
        if (value && value.byteLength > 0) {
          parts.push(value);
          total += value.byteLength;
        }
      }
    } catch (error) {
      if (error instanceof StreamStallError && !controller.signal.aborted) {
        controller.abort(error);
      }
      throw error;
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
      void reader.cancel().catch(() => {});
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }

  private async readChunkWithStallTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs: number,
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    let timer: number | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        reject(new StreamStallError('Audio stream stalled'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([reader.read(), stalled]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runDownload(dGen: number, startOffset: number): Promise<void> {
    const state: DownloadState = {
      startOffset,
      position: startOffset,
    };
    let resumes = 0;
    try {
      for (;;) {
        const before = state.position;
        try {
          await this.readConnection(dGen, state);
          if (!this.aborted && dGen === this.downloadGen) {
            this.cacheComplete = true;
            if (this.format) this.callbacks.onProgress(this.bufferedSeconds);
            this.wakeData();
          }
          return;
        } catch (error) {
          if (this.aborted || dGen !== this.downloadGen) return;
          if (
            error instanceof AudioHttpError &&
            error.status === 416 &&
            state.position > startOffset
          ) {
            // Nothing left past the resume offset: the server overstated the length.
            this.cacheComplete = true;
            if (this.format) this.callbacks.onProgress(this.bufferedSeconds);
            this.wakeData();
            return;
          }
          if (state.position > before) resumes = 0;
          const resumable =
            error === state.transportError &&
            state.position > startOffset &&
            isRetryableStreamError(error) &&
            resumes < MAX_RESUMES;
          if (!resumable) throw error;
          await this.delay(RESUME_DELAY * 2 ** resumes++);
          // Reconnect only once audio or cache growth is needed (a long pause stays offline).
          await this.waitDownloadBackpressure(dGen);
          if (this.aborted || dGen !== this.downloadGen) return;
        }
      }
    } catch (error) {
      if (this.aborted || dGen !== this.downloadGen) return;
      this.downloadError = error;
      this.wakeData();
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /**
   * Read one HTTP response, starting at `state.position`, into the byte cache.
   * Throws on failure; `state.transportError` marks network-side failures.
   */
  private async readConnection(dGen: number, state: DownloadState): Promise<void> {
    const controller = new AbortController();
    this.downloadController = controller;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const transport = <T>(promise: Promise<T>): Promise<T> =>
      promise.catch((error: unknown) => {
        state.transportError = error;
        throw error;
      });

    try {
      const headers: Record<string, string> = {};
      const resuming = state.position > state.startOffset;
      let ranged = state.position > 0 && this.acceptRanges !== false;
      if (ranged) headers.Range = `bytes=${state.position}-`;

      const headerTimeout = this.foreground && !resuming ? STARTUP_STALL_MS : STREAM_STALL_MS;
      let response: Response;
      try {
        response = await transport(
          this.fetchWithFallback({ headers }, controller, headerTimeout, ranged),
        );
      } catch (error) {
        // Probing an unknown server: an engine that still preflights cross-origin Range
        // fails the request outright if the server rejects OPTIONS. Retry once plainly.
        if (
          !ranged ||
          this.acceptRanges !== undefined ||
          !(error instanceof TypeError) ||
          this.aborted ||
          dGen !== this.downloadGen
        ) {
          throw error;
        }
        ranged = false;
        delete headers.Range;
        state.transportError = undefined;
        response = await transport(
          this.fetchWithFallback({ headers }, controller, headerTimeout, false),
        );
        // Only a plain request succeeding where the ranged one failed proves Range is
        // the problem (a real outage fails both and leaves support unknown).
        this.acceptRanges = false;
      }
      if (this.aborted || dGen !== this.downloadGen) {
        void response.body?.cancel().catch(() => {});
        return;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !this.contentType) this.contentType = contentType;
      const acceptRangesHeader = (response.headers.get('accept-ranges') ?? '').toLowerCase();
      if (response.status === 206 || acceptRangesHeader.includes('bytes')) {
        this.acceptRanges = true;
      } else if (ranged || acceptRangesHeader === 'none') {
        // A full 200 to a Range request: the server ignores ranges.
        this.acceptRanges = false;
      }

      let bodyStart = 0;
      if (response.status === 206) {
        const range = /bytes\s+(\d+)-\d+\/(\d+|\*)/i.exec(
          response.headers.get('content-range') ?? '',
        );
        bodyStart = range ? Number(range[1]) : ranged ? state.position : 0;
        if (range && range[2] !== '*') this.contentLength = Number(range[2]);
      } else if (state.startOffset === 0 && !resuming) {
        const cl = Number(response.headers.get('content-length'));
        if (Number.isFinite(cl) && cl > 0) this.contentLength = cl;
      }
      if (this.contentLength !== undefined && this.contentLength > MAX_LOCAL_CACHE_BYTES) {
        this.cacheEnabled = false;
        this.evictConsumedChunks();
      }
      if (bodyStart > state.position) {
        throw new UnsupportedStreamError('Server returned a range past the requested offset');
      }
      // A 200 (or an earlier range) repeats bytes the pipeline already has: skip them.
      let skip = state.position - bodyStart;

      if (!response.body?.getReader) {
        const stallMs = this.hasProducedAudio ? STREAM_STALL_MS : STARTUP_STALL_MS;
        const all = await transport(
          this.readResponseBytesWithStallTimeout(response, controller, stallMs),
        );
        if (this.aborted || dGen !== this.downloadGen) return;
        const slice = skip > 0 ? all.subarray(skip) : all;
        state.position += slice.byteLength;
        if (slice.byteLength > 0) {
          this.appendCacheChunk(slice);
          this.wakeData();
        }
        return;
      }

      reader = response.body.getReader();
      while (!this.aborted && dGen === this.downloadGen) {
        await this.waitDownloadBackpressure(dGen);
        if (this.aborted || dGen !== this.downloadGen) break;

        const stallMs = this.hasProducedAudio ? STREAM_STALL_MS : STARTUP_STALL_MS;
        const { done, value } = await transport(this.readChunkWithStallTimeout(reader, stallMs));
        if (this.aborted || dGen !== this.downloadGen) break;
        if (done) {
          if (this.contentLength !== undefined && state.position < this.contentLength) {
            // The connection closed early (e.g. an idle connection dropped during pause).
            state.transportError = new StreamStallError('Audio stream ended early');
            throw state.transportError;
          }
          return;
        }

        if (!value || value.byteLength === 0) continue;
        let chunk = value;
        if (skip > 0) {
          if (chunk.byteLength <= skip) {
            skip -= chunk.byteLength;
            continue;
          }
          chunk = chunk.subarray(skip);
          skip = 0;
        }
        state.position += chunk.byteLength;
        this.appendCacheChunk(chunk);
        this.wakeData();
        if (this.format) this.callbacks.onProgress(this.bufferedSeconds);
      }
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          /* Reader already closed. */
        }
      }
      if (this.downloadController === controller) this.downloadController = undefined;
    }
  }

  private async runDecode(gen: number, seekTarget: SeekTarget | null): Promise<void> {
    const controller = new AbortController();
    this.decodeController = controller;
    try {
      const startOffset = seekTarget?.byteOffset ?? 0;
      const decodeFromOrigin =
        seekTarget === null ||
        (seekTarget.targetSample === 0 &&
          this.format !== null &&
          seekTarget.byteOffset === this.format.dataOffset);
      if (seekTarget && this.contentLength !== undefined && startOffset >= this.contentLength) {
        // Seeking to or past exact EOF: finish cleanly without triggering HTTP 416.
        await this.finishStream(gen, decodeFromOrigin);
        return;
      }
      if (seekTarget && this.format && this.format.codec !== 'pcm') {
        await this.configureDecoder(this.format, gen);
      }

      let readPos = startOffset;
      this.decodeOffset = readPos;
      let sniffBuf: Uint8Array = new Uint8Array(0);
      let cacheIdx = 0;
      let cacheBase = this.cacheStartOffset;

      while (!this.aborted && !this.failed && gen === this.streamGen) {
        await this.waitDecodeBackpressure(gen);
        if (this.aborted || this.failed || gen !== this.streamGen) return;

        if (readPos >= this.cacheEndOffset) {
          if (this.downloadError !== undefined) throw this.downloadError;
          if (this.cacheComplete) {
            if (!this.demuxer && sniffBuf.byteLength > 0) {
              throw new UnsupportedStreamError('Truncated audio header');
            }
            await this.finishStream(gen, decodeFromOrigin);
            return;
          }
          await this.waitForData(gen, readPos);
          continue;
        }

        if (this.cacheStartOffset > cacheBase) {
          cacheIdx = 0;
          cacheBase = this.cacheStartOffset;
        }
        while (
          cacheIdx < this.cacheChunks.length &&
          cacheBase + this.cacheChunks[cacheIdx].byteLength <= readPos
        ) {
          cacheBase += this.cacheChunks[cacheIdx].byteLength;
          cacheIdx++;
        }
        if (cacheIdx >= this.cacheChunks.length) {
          await this.waitForData(gen, readPos);
          continue;
        }

        const part = this.cacheChunks[cacheIdx];
        const inner = readPos - cacheBase;
        const slice = inner > 0 ? part.subarray(inner) : part;
        readPos += slice.byteLength;
        this.decodeOffset = readPos;
        if (!this.cacheEnabled) {
          this.evictConsumedChunks();
          this.wakeDownload();
        }

        let chunk = slice;
        if (!this.demuxer) {
          sniffBuf = concatBytes(sniffBuf, chunk);
          const kind = detectContainer(sniffBuf, this.contentType, this.url);
          if (kind === null) continue;
          if (kind === 'unknown') {
            throw new UnsupportedStreamError('Unsupported audio container for streaming');
          }
          this.container = kind;
          this.demuxer = createDemuxer(kind, this.contentLength);
          chunk = sniffBuf;
          sniffBuf = new Uint8Array(0);
        }
        await this.handleBytes(chunk, this.contentType, gen, controller);
      }
    } catch (error) {
      if (this.aborted || gen !== this.streamGen) return;
      this.failed = true;
      this.stopDownload();
      this.closeDecoder();
      this.cacheEnabled = false;
      this.cacheChunks = [];
      this.cacheStartOffset = 0;
      this.cacheEndOffset = 0;
      this.readyReject(error);
      this.callbacks.onError(error);
    } finally {
      if (this.decodeController === controller) this.decodeController = undefined;
    }
  }

  private async handleBytes(
    chunk: Uint8Array,
    contentType: string,
    gen: number,
    controller?: AbortController,
  ): Promise<void> {
    if (!this.demuxer) {
      const kind = detectContainer(chunk, contentType, this.url);
      if (!kind || kind === 'unknown') {
        throw new UnsupportedStreamError('Unsupported audio container for streaming');
      }
      this.container = kind;
      this.demuxer = createDemuxer(kind, this.contentLength);
    }

    let packets = this.demuxer.push(chunk);

    // Handle non-fast-start MP4 where `moov` sits after `mdat`.
    if (!this.format && this.demuxer.pendingMoovOffset !== undefined && this.demuxer.supplyMoov) {
      if (this.acceptRanges === false) {
        throw new UnsupportedStreamError('MP4 moov at end without Range support');
      }
      const moovOffset = this.demuxer.pendingMoovOffset;
      const moovController = controller ?? new AbortController();
      const moovResp = await this.fetchWithFallback(
        { headers: { Range: `bytes=${moovOffset}-` } },
        moovController,
        STARTUP_STALL_MS,
        true,
      );
      if (this.aborted || gen !== this.streamGen) {
        void moovResp.body?.cancel().catch(() => {});
        return;
      }
      if (moovResp.status !== 206) {
        void moovResp.body?.cancel().catch(() => {});
        this.acceptRanges = false;
        throw new UnsupportedStreamError('MP4 moov at end without Range support');
      }
      this.acceptRanges = true;
      const moovBytes = await this.readResponseBytesWithStallTimeout(
        moovResp,
        moovController,
        STARTUP_STALL_MS,
      );
      if (this.aborted || gen !== this.streamGen) return;
      packets = this.demuxer.supplyMoov(moovBytes);
    }

    await this.initFormatIfNeeded(gen);
    if (this.aborted || gen !== this.streamGen) return;
    this.syncDemuxerFormat();
    if (this.aborted || gen !== this.streamGen) return;

    if (packets.length > 0) {
      await this.decodePackets(packets, gen);
    }
  }

  private syncDemuxerFormat(): void {
    const nextDemuxerFormat = this.demuxer?.format;
    if (!this.format || !nextDemuxerFormat) return;
    const prevDemuxerFormat = this.syncedDemuxerFormat;
    if (prevDemuxerFormat && nextDemuxerFormat === prevDemuxerFormat) return;
    this.syncedDemuxerFormat = nextDemuxerFormat;
    if (!prevDemuxerFormat) {
      const nextByteRate = nextDemuxerFormat.byteRate ?? this.format.byteRate;
      const nextDuration = !this.exactDurationConfirmed
        ? (nextDemuxerFormat.duration ?? this.format.duration)
        : this.format.duration;
      if (nextByteRate !== this.format.byteRate || nextDuration !== this.format.duration) {
        this.format = {
          ...this.format,
          byteRate: nextByteRate,
          duration: nextDuration,
        };
      }
      this.callbacks.onFormat(this.format);
      return;
    }
    const nextByteRate =
      nextDemuxerFormat.byteRate !== prevDemuxerFormat.byteRate
        ? nextDemuxerFormat.byteRate
        : this.format.byteRate;
    const nextDuration =
      !this.exactDurationConfirmed && nextDemuxerFormat.duration !== prevDemuxerFormat.duration
        ? nextDemuxerFormat.duration
        : this.format.duration;
    if (nextByteRate === this.format.byteRate && nextDuration === this.format.duration) return;
    this.format = {
      ...this.format,
      byteRate: nextByteRate,
      duration: nextDuration,
    };
    this.callbacks.onFormat(this.format);
  }

  private async initFormatIfNeeded(gen: number): Promise<void> {
    if (this.format || !this.demuxer?.format) return;
    const demuxerFormat = this.demuxer.format;
    let fmt = demuxerFormat;
    if (this.container === 'mp3') {
      // LAME's header excludes the decoder's own synthesis delay; trim it where the
      // browser's decoder still emits it, so the track starts and ends on its own samples.
      this.decoderDelay = await mp3DecoderDelay();
      if (this.aborted || gen !== this.streamGen) return;
      fmt = {
        ...fmt,
        trimStart: fmt.trimStart + this.decoderDelay,
        trimEnd: Math.max(0, fmt.trimEnd - this.decoderDelay),
      };
    }
    this.format = fmt;
    this.trimStartRemaining = fmt.trimStart;
    this.resampler = new StreamingResampler(fmt.sampleRate, this.targetSampleRate, fmt.channels);
    if (fmt.codec !== 'pcm') {
      await this.configureDecoder(fmt, gen);
    }
    if (this.aborted || gen !== this.streamGen) return;
    this.syncedDemuxerFormat = demuxerFormat;
    this.callbacks.onFormat(fmt);
  }

  private async configureDecoder(fmt: AudioFormat, gen: number): Promise<void> {
    if (typeof AudioDecoder !== 'function' || !fmt.webCodecsCodec) {
      throw new UnsupportedStreamError('WebCodecs AudioDecoder unavailable');
    }
    const config: AudioDecoderConfig = {
      codec: fmt.webCodecsCodec,
      sampleRate: fmt.sampleRate,
      numberOfChannels: fmt.channels,
      ...(fmt.description ? { description: fmt.description } : {}),
    };
    if (!this.decoderConfigVerified) {
      const support = await AudioDecoder.isConfigSupported(config);
      if (this.aborted || gen !== this.streamGen) return;
      if (!support.supported) {
        throw new UnsupportedStreamError(`Unsupported WebCodecs codec: ${fmt.webCodecsCodec}`);
      }
      this.decoderConfigVerified = true;
    }

    this.closeDecoder();
    let decodeError: unknown;
    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          if (this.aborted || gen !== this.streamGen) return;
          const pcm = extractAudioData(audioData);
          this.handleDecodedPcm(pcm, gen);
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        decodeError = err;
        if (!this.aborted && !this.failed && gen === this.streamGen) {
          this.failed = true;
          ++this.streamGen;
          this.stopDownload();
          this.closeDecoder();
          this.cacheEnabled = false;
          this.cacheChunks = [];
          this.cacheStartOffset = 0;
          this.cacheEndOffset = 0;
          this.readyReject(err);
          this.callbacks.onError(err);
        }
      },
    });
    decoder.configure(config);
    if (decodeError) throw decodeError;
    this.decoder = decoder;
  }

  private async decodePackets(packets: DemuxedPacket[], gen: number): Promise<void> {
    const fmt = this.format;
    if (!fmt) return;

    if (fmt.codec === 'pcm') {
      for (const pkt of packets) {
        if (this.aborted || gen !== this.streamGen) return;
        const pcm = decodePcmPacket(pkt.data, fmt);
        this.handleDecodedPcm(pcm, gen);
      }
      return;
    }

    const decoder = this.decoder;
    if (decoder?.state !== 'configured') return;

    for (const pkt of packets) {
      if (this.aborted || gen !== this.streamGen) return;
      while (decoder.decodeQueueSize > 32 && !this.aborted && gen === this.streamGen) {
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      if (this.aborted || gen !== this.streamGen || decoder.state !== 'configured') return;
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: pkt.timestampUs,
          duration: pkt.durationUs,
          data: pkt.data,
        }),
      );
    }
  }

  private handleDecodedPcm(channels: Float32Array[], gen: number): void {
    const fmt = this.format;
    if (!fmt || this.aborted || gen !== this.streamGen) return;
    let frames = channels[0]?.length ?? 0;
    if (frames === 0) return;

    let slice = channels;
    // Trim leading priming / encoder delay frames (or post-seek overshoot).
    if (this.trimStartRemaining > 0) {
      if (frames <= this.trimStartRemaining) {
        this.trimStartRemaining -= frames;
        return;
      }
      slice = sliceChannels(slice, this.trimStartRemaining, frames);
      frames -= this.trimStartRemaining;
      this.trimStartRemaining = 0;
    }

    // Hold back a trailing window when encoder padding (`trimEnd`) must be discarded at EOF.
    if (fmt.trimEnd > 0) {
      this.trimEndWindow.push(slice);
      this.trimEndWindowFrames += frames;
      while (this.trimEndWindowFrames > fmt.trimEnd && this.trimEndWindow.length > 0) {
        const excess = this.trimEndWindowFrames - fmt.trimEnd;
        const head = this.trimEndWindow[0];
        const headLen = head[0].length;
        if (headLen <= excess) {
          this.trimEndWindow.shift();
          this.trimEndWindowFrames -= headLen;
          this.emitValidPcm(head, headLen);
        } else {
          const emitPart = sliceChannels(head, 0, excess);
          this.trimEndWindow[0] = sliceChannels(head, excess, headLen);
          this.trimEndWindowFrames -= excess;
          this.emitValidPcm(emitPart, excess);
        }
      }
      return;
    }

    this.emitValidPcm(slice, frames);
  }

  private emitValidPcm(channels: Float32Array[], sourceFrames: number): void {
    const fmt = this.format;
    if (!fmt || sourceFrames === 0) return;
    this.decodedSourceFrames += sourceFrames;

    const outChannels = this.resampler ? this.resampler.process(channels) : channels;
    const outFrames = outChannels[0]?.length ?? 0;
    if (outFrames === 0) return;

    this.emittedOutputFrames += outFrames;
    if (!this.hasProducedAudio) {
      this.hasProducedAudio = true;
      this.readyResolve();
    }

    if (this.mode === 'preload') {
      this.prebuffer.push(outChannels);
      this.prebufferedFrames += outFrames;
    } else {
      this.callbacks.onPcm(outChannels, outFrames);
    }

    this.callbacks.onProgress(this.bufferedSeconds);
  }

  private async finishStream(gen: number, decodeFromOrigin: boolean): Promise<void> {
    if (this.aborted || this.failed || gen !== this.streamGen) return;
    if (this.demuxer) {
      const tailPackets = this.demuxer.flush();
      await this.initFormatIfNeeded(gen);
      if (this.aborted || this.failed || gen !== this.streamGen) return;
      this.syncDemuxerFormat();
      if (this.aborted || this.failed || gen !== this.streamGen) return;
      if (tailPackets.length > 0) {
        await this.decodePackets(tailPackets, gen);
      }
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;
    if (this.decoder && this.decoder.state === 'configured') {
      await this.decoder.flush();
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;

    // Discard held `trimEnd` padding frames cleanly at EOF.
    this.trimEndWindow = [];
    this.trimEndWindowFrames = 0;

    // Flush resampler lookahead samples.
    const resampledTail = this.resampler?.flush();
    if (resampledTail && (resampledTail[0]?.length ?? 0) > 0) {
      const outFrames = resampledTail[0].length;
      this.emittedOutputFrames += outFrames;
      if (!this.hasProducedAudio) {
        this.hasProducedAudio = true;
        this.readyResolve();
      }
      if (this.mode === 'preload') {
        this.prebuffer.push(resampledTail);
        this.prebufferedFrames += outFrames;
      } else {
        this.callbacks.onPcm(resampledTail, outFrames);
      }
    }

    if (!this.format) {
      throw new UnsupportedStreamError('Stream ended without valid audio format');
    }
    if (!this.hasProducedAudio) {
      this.hasProducedAudio = true;
      this.readyResolve();
    }

    // Refine exact duration only after a continuous decode from the beginning of the track;
    // approximate seeks seed `decodedSourceFrames` from an estimate and must not overwrite duration.
    if (decodeFromOrigin) {
      const exactDuration = this.decodedSourceFrames / this.format.sampleRate;
      if (exactDuration > 0) {
        this.exactDurationConfirmed = true;
        if (exactDuration !== this.format.duration) {
          this.format = {
            ...this.format,
            totalFrames: this.decodedSourceFrames,
            duration: exactDuration,
          };
          this.callbacks.onFormat(this.format);
        }
      }
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;

    this.finished = true;
    this.closeDecoder();
    if (this.mode === 'active') {
      this.callbacks.onEnd();
    }
  }
}
