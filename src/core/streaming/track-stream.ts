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
const MAX_LOCAL_CACHE_BYTES = 16 * 1024 * 1024;
/** Consecutive reconnects without progress before a mid-track network failure is final. */
const MAX_RESUMES = 3;
const RESUME_DELAY = 400;

/** Progress of one runStream() across reconnects. */
interface ConnectionState {
  readonly seekTarget: SeekTarget | null;
  /** Absolute byte offset of the next byte the demuxer expects. */
  position: number;
  /** Bytes collected before the container could be identified. */
  sniffBuf: Uint8Array;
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

  private controller?: AbortController;
  private container?: ContainerKind;
  /** Leading decoder output samples that precede sample 0 after every decoder reset. */
  private decoderDelay = 0;
  private demuxer: StreamDemuxer | null = null;
  private decoder: AudioDecoder | null = null;
  private resampler: StreamingResampler | null = null;
  private format: AudioFormat | null = null;

  private contentLength?: number;
  /**
   * Byte-range support: `undefined` until a response settles it. Many CDNs answer
   * Range requests without advertising `Accept-Ranges` on a plain GET, so an unknown
   * server is probed with Range on the first seek or reconnect rather than assumed not
   * to support it (which would re-download the file from byte 0 each time).
   */
  private acceptRanges?: boolean;
  private localCache: Uint8Array[] | null = [];
  private localCacheBytes = 0;
  private localCacheComplete = false;

  private prebuffer: Float32Array[][] = [];
  private prebufferedFrames = 0;
  private wakeResolver: (() => void) | null = null;

  private decodedSourceFrames = 0;
  private emittedOutputFrames = 0;
  private trimStartRemaining = 0;
  private trimEndWindow: Float32Array[][] = [];
  private trimEndWindowFrames = 0;
  private hasProducedAudio = false;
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

  get isFailed(): boolean {
    return this.failed;
  }

  get bufferedSeconds(): number {
    if (!this.format) return 0;
    return this.decodedSourceFrames / this.format.sampleRate;
  }

  start(): void {
    if (this.started || this.aborted) return;
    this.started = true;
    void this.runStream(++this.streamGen, null);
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

  /** Wake backpressure wait (called when the worklet drains below low-water mark). */
  wake(): void {
    if (this.wakeResolver) {
      const resolve = this.wakeResolver;
      this.wakeResolver = null;
      resolve();
    }
  }

  /**
   * Seek to a target time in seconds. Uses HTTP Range when supported, or
   * replays from local raw cache when the server does not support Range.
   */
  seek(targetSeconds: number): number | null {
    const fmt = this.format;
    const demuxer = this.demuxer;
    if (!fmt || !demuxer || this.aborted) return null;
    const plan = demuxer.seekPlan(targetSeconds, this.contentLength);
    if (!plan) return null;

    const gen = ++this.streamGen;
    this.abortTransportOnly();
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

    // Always start after the current turn so AlbumAudio can update workletId and
    // reset the worklet before an immediate EOF seek can invoke onEnd().
    queueMicrotask(() => {
      if (!this.aborted && gen === this.streamGen) void this.runStream(gen, plan);
    });
    return actualStartSample / fmt.sampleRate;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    ++this.streamGen;
    this.abortTransportOnly();
    this.closeDecoder();
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.localCache = null;
    this.wake();
  }

  private abortTransportOnly(): void {
    if (this.controller) {
      this.controller.abort();
      this.controller = undefined;
    }
    this.wake();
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

  private needsBackpressure(): boolean {
    if (this.aborted) return false;
    if (this.mode === 'preload') {
      return this.prebufferedFrames >= Math.ceil(PRELOAD_BUFFER_SECONDS * this.targetSampleRate);
    }
    if (this.pausedByUser && this.hasProducedAudio) return true;
    const queued = this.callbacks.getQueuedFrames();
    return queued >= Math.ceil(HIGH_WATER_SECONDS * this.targetSampleRate);
  }

  private async waitBackpressure(gen: number): Promise<void> {
    while (!this.aborted && gen === this.streamGen && this.needsBackpressure()) {
      await new Promise<void>((resolve) => {
        this.wakeResolver = resolve;
      });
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
    init: RequestInit,
    controller: AbortController,
    timeoutMs: number,
  ): Promise<Response> {
    let timer: number | undefined;
    let timedOut = false;
    const stallController = new AbortController();
    const onAbort = () => stallController.abort(controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) stallController.abort(controller.signal.reason);

    timer = window.setTimeout(() => {
      timedOut = true;
      stallController.abort(new StreamStallError('Audio header stall'));
    }, timeoutMs);

    try {
      const response = await fetch(this.url, { ...init, signal: stallController.signal });
      if (!response.ok) throw new AudioHttpError(response.status);
      return response;
    } catch (error) {
      if (timedOut) throw new StreamStallError('Audio header stall');
      throw error;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    }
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

  private async runStream(gen: number, seekTarget: SeekTarget | null): Promise<void> {
    try {
      // Fast path: seeking within an already-cached non-Range response requires zero network calls.
      if (seekTarget && this.localCache && this.localCacheComplete && this.acceptRanges !== true) {
        await this.replayFromLocalCache(gen, seekTarget);
        return;
      }
      const startOffset = seekTarget?.byteOffset ?? 0;
      if (seekTarget && this.contentLength !== undefined && startOffset >= this.contentLength) {
        // Seeking to or past exact EOF: finish cleanly without triggering HTTP 416.
        await this.finishStream(gen);
        return;
      }
      if (seekTarget && this.format && this.format.codec !== 'pcm') {
        await this.configureDecoder(this.format, gen);
      }

      const state: ConnectionState = {
        seekTarget,
        position: startOffset,
        sniffBuf: new Uint8Array(0),
      };
      let resumes = 0;
      for (;;) {
        const before = state.position;
        try {
          await this.readConnection(gen, state);
          return;
        } catch (error) {
          if (this.aborted || gen !== this.streamGen) return;
          if (
            error instanceof AudioHttpError &&
            error.status === 416 &&
            state.position > startOffset
          ) {
            // Nothing left past the resume offset: the server overstated the length.
            await this.finishStream(gen);
            return;
          }
          // Only transport failures after bytes already arrived are resumed here: the
          // decoder state is intact, so the stream continues from the exact byte it lost.
          if (state.position > before) resumes = 0;
          const resumable =
            error === state.transportError &&
            state.position > startOffset &&
            isRetryableStreamError(error) &&
            resumes < MAX_RESUMES;
          if (!resumable) throw error;
          await this.delay(RESUME_DELAY * 2 ** resumes++);
          // Reconnect only once audio is needed again (a long pause stays offline).
          await this.waitBackpressure(gen);
          if (this.aborted || gen !== this.streamGen) return;
        }
      }
    } catch (error) {
      if (this.aborted || gen !== this.streamGen) return;
      this.failed = true;
      this.closeDecoder();
      this.readyReject(error);
      this.callbacks.onError(error);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /**
   * Read one HTTP response, starting at `state.position`, into the pipeline.
   * Throws on failure; `state.transportError` marks network-side failures.
   */
  private async readConnection(gen: number, state: ConnectionState): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const transport = <T>(promise: Promise<T>): Promise<T> =>
      promise.catch((error: unknown) => {
        state.transportError = error;
        throw error;
      });

    try {
      const { seekTarget } = state;
      const headers: Record<string, string> = {};
      const resuming = state.position > (seekTarget?.byteOffset ?? 0);
      let ranged = state.position > 0 && this.acceptRanges !== false;
      if (ranged) headers.Range = `bytes=${state.position}-`;

      const headerTimeout = this.foreground && !resuming ? STARTUP_STALL_MS : STREAM_STALL_MS;
      let response: Response;
      try {
        response = await transport(
          this.fetchWithStallTimeout({ headers }, controller, headerTimeout),
        );
      } catch (error) {
        // Probing an unknown server: an engine that still preflights cross-origin Range
        // fails the request outright if the server rejects OPTIONS. Retry once plainly.
        if (
          !ranged ||
          this.acceptRanges !== undefined ||
          !(error instanceof TypeError) ||
          this.aborted ||
          gen !== this.streamGen
        ) {
          throw error;
        }
        ranged = false;
        delete headers.Range;
        state.transportError = undefined;
        response = await transport(
          this.fetchWithStallTimeout({ headers }, controller, headerTimeout),
        );
        // Only a plain request succeeding where the ranged one failed proves Range is
        // the problem (a real outage fails both and leaves support unknown).
        this.acceptRanges = false;
      }
      if (this.aborted || gen !== this.streamGen) {
        void response.body?.cancel().catch(() => {});
        return;
      }

      const contentType = response.headers.get('content-type') ?? '';
      const acceptRangesHeader = (response.headers.get('accept-ranges') ?? '').toLowerCase();
      if (response.status === 206 || acceptRangesHeader.includes('bytes')) {
        this.acceptRanges = true;
        // Server supports Range: no need to hold raw bytes in memory for seeking.
        this.localCache = null;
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
      } else if (!seekTarget && !resuming) {
        const cl = Number(response.headers.get('content-length'));
        if (Number.isFinite(cl) && cl > 0) this.contentLength = cl;
      }
      if (bodyStart > state.position) {
        throw new UnsupportedStreamError('Server returned a range past the requested offset');
      }
      // A 200 (or an earlier range) repeats bytes the pipeline already has: skip them.
      let skip = state.position - bodyStart;
      const caching = !seekTarget && !!this.localCache;

      if (!response.body?.getReader) {
        const all = new Uint8Array(await transport(response.arrayBuffer()));
        if (this.aborted || gen !== this.streamGen) return;
        const slice = skip > 0 ? all.subarray(skip) : all;
        state.position += slice.byteLength;
        if (caching && this.localCache) {
          if (this.localCacheBytes + slice.byteLength <= MAX_LOCAL_CACHE_BYTES) {
            this.localCache.push(slice.slice());
            this.localCacheBytes += slice.byteLength;
            this.localCacheComplete = true;
          } else {
            this.localCache = null;
          }
        }
        await this.feed(slice, contentType, gen, controller, state);
        await this.finishStream(gen);
        return;
      }

      reader = response.body.getReader();
      while (!this.aborted && gen === this.streamGen) {
        await this.waitBackpressure(gen);
        if (this.aborted || gen !== this.streamGen) break;

        const stallMs = this.hasProducedAudio ? STREAM_STALL_MS : STARTUP_STALL_MS;
        const { done, value } = await transport(this.readChunkWithStallTimeout(reader, stallMs));
        if (this.aborted || gen !== this.streamGen) break;
        if (done) {
          if (this.contentLength !== undefined && state.position < this.contentLength) {
            // The connection closed early (e.g. an idle connection dropped during pause).
            state.transportError = new StreamStallError('Audio stream ended early');
            throw state.transportError;
          }
          if (!this.demuxer && state.sniffBuf.byteLength > 0) {
            throw new UnsupportedStreamError('Truncated audio header');
          }
          if (caching && this.localCache) this.localCacheComplete = true;
          await this.finishStream(gen);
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

        if (caching && this.localCache) {
          if (this.localCacheBytes + chunk.byteLength <= MAX_LOCAL_CACHE_BYTES) {
            this.localCache.push(chunk.slice());
            this.localCacheBytes += chunk.byteLength;
          } else {
            this.localCache = null;
          }
        }

        await this.feed(chunk, contentType, gen, controller, state);
      }
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          /* Reader already closed. */
        }
      }
      if (this.controller === controller) this.controller = undefined;
    }
  }

  /** Sniff the container on the first bytes, then hand bytes to the demuxer. */
  private async feed(
    bytes: Uint8Array,
    contentType: string,
    gen: number,
    controller: AbortController,
    state: ConnectionState,
  ): Promise<void> {
    let chunk = bytes;
    if (!this.demuxer) {
      state.sniffBuf = concatBytes(state.sniffBuf, chunk);
      const kind = detectContainer(state.sniffBuf, contentType, this.url);
      if (kind === null) return;
      if (kind === 'unknown') {
        throw new UnsupportedStreamError('Unsupported audio container for streaming');
      }
      this.container = kind;
      this.demuxer = createDemuxer(kind, this.contentLength);
      chunk = state.sniffBuf;
      state.sniffBuf = new Uint8Array(0);
    }
    await this.handleBytes(chunk, contentType, gen, controller);
  }

  private async replayFromLocalCache(gen: number, seekTarget: SeekTarget): Promise<void> {
    if (!this.localCache || !this.format || !this.demuxer) return;
    if (this.format.codec !== 'pcm') {
      await this.configureDecoder(this.format, gen);
    }
    let skip = seekTarget.byteOffset;
    for (const part of this.localCache) {
      if (this.aborted || gen !== this.streamGen) return;
      await this.waitBackpressure(gen);
      if (this.aborted || gen !== this.streamGen) return;
      if (skip >= part.byteLength) {
        skip -= part.byteLength;
        continue;
      }
      const slice = skip > 0 ? part.subarray(skip) : part;
      skip = 0;
      await this.handleBytes(slice, '', gen);
    }
    await this.finishStream(gen);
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
      const moovResp = await this.fetchWithStallTimeout(
        { headers: { Range: `bytes=${moovOffset}-` } },
        controller ?? new AbortController(),
        STARTUP_STALL_MS,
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
      const moovBytes = new Uint8Array(await moovResp.arrayBuffer());
      packets = this.demuxer.supplyMoov(moovBytes);
    }

    if (!this.format && this.demuxer.format) {
      let fmt = this.demuxer.format;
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
      this.callbacks.onFormat(fmt);
      if (this.aborted || gen !== this.streamGen) return;
    }

    if (packets.length > 0) {
      await this.decodePackets(packets, gen);
    }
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
    const support = await AudioDecoder.isConfigSupported(config);
    if (this.aborted || gen !== this.streamGen) return;
    if (!support.supported) {
      throw new UnsupportedStreamError(`Unsupported WebCodecs codec: ${fmt.webCodecsCodec}`);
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
        if (!this.aborted && gen === this.streamGen) {
          this.failed = true;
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

    this.callbacks.onProgress(this.decodedSourceFrames / fmt.sampleRate);
  }

  private async finishStream(gen: number): Promise<void> {
    if (this.aborted || gen !== this.streamGen) return;
    if (this.demuxer) {
      const tailPackets = this.demuxer.flush();
      if (tailPackets.length > 0) {
        await this.decodePackets(tailPackets, gen);
      }
    }
    if (this.decoder && this.decoder.state === 'configured') {
      await this.decoder.flush();
    }
    if (this.aborted || gen !== this.streamGen) return;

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

    // Refine exact duration now that total decoded frames are known.
    const exactDuration = this.decodedSourceFrames / this.format.sampleRate;
    if (exactDuration > 0 && exactDuration !== this.format.duration) {
      this.format = {
        ...this.format,
        totalFrames: this.decodedSourceFrames,
        duration: exactDuration,
      };
      this.callbacks.onFormat(this.format);
    }
    if (this.aborted || gen !== this.streamGen) return;

    this.finished = true;
    this.closeDecoder();
    if (this.mode === 'active') {
      this.callbacks.onEnd();
    }
  }
}
