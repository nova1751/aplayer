import {
  type ChunkDiskCache,
  DEFAULT_MIN_DISK_FILE_BYTES,
  INITIAL_RANGE_BYTES,
  MIN_RANGE_CHUNK_BYTES,
  RANGE_CHUNK_BYTES,
  canonicalChunkFor,
} from './chunk-disk-cache';
import { type ContainerKind, createDemuxer, detectContainer } from './demuxer';
import { downmixToStereo } from './downmix';
import { FLAC_SEEK_LEAD_SECONDS } from './flac-demuxer';
import { flacDescriptionForm, flacDescriptionToDfla } from './flac-description';
import { mp3DecoderDelay } from './mp3-decoder-delay';
import { StreamingResampler } from './resampler';
import {
  type ActiveDownloadHandle,
  type CachePin,
  DEFAULT_PROTECT_AHEAD,
  SongCache,
} from './song-cache';
import type { AudioFormat, DemuxedPacket, SeekTarget, StreamDemuxer } from './types';
import { decodePcmPacket } from './wav-demuxer';

export class AudioHttpError extends Error {
  readonly status: number;
  readonly contentRange?: string;
  constructor(status: number, contentRange?: string) {
    super(`Audio HTTP ${status}`);
    this.status = status;
    this.contentRange = contentRange;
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
  /** Called when a server-side version change discards prior PCM and restarts at `time` seconds. */
  onReset?: (time: number) => void;
  /** Current number of frames already queued in the AudioWorklet for this track. */
  getQueuedFrames: () => number;
  /** Current audible playback position in seconds (used when re-seeking after a version change). */
  getPlaybackTime?: () => number;
  /**
   * Optional hook invoked at EOF so a matching-rate successor can adopt this stream's
   * live FIR resampler state (phase & filter history) for click-free album transitions.
   * Return `true` if adopted (caller skips `resampler.flush()`).
   */
  takeResampler?: (resampler: StreamingResampler) => boolean;
}

const STARTUP_STALL_MS = 4000;
const STREAM_STALL_MS = 12000;
const DECODE_STALL_MS = 5000;
const PRELOAD_BUFFER_SECONDS = 2.5;
const HIGH_WATER_SECONDS = 8;
const LOW_WATER_SECONDS = 4;
/** Minimum interval between non-terminal progress UI updates while chunks stream in. */
const PROGRESS_THROTTLE_MS = 50;
/** Largest share of the cache budget one file may occupy when downloading to the end (192 MiB on 256 MiB desktop, 48 MiB on 64 MiB mobile). */
const FILL_CACHE_SHARE = 0.75;
/**
 * Seconds of active playback before large-file chunks are persisted to L2 Cache API.
 * Keeps accidental clicks / quick skips from writing to disk while L1 RAM still fills immediately.
 */
const DISK_PERSIST_AFTER_SECONDS = 10;

/** The user asked to save data, or the connection is too slow to fetch whole tracks ahead. */
function prefersReducedData(): boolean {
  const connection =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
          .connection
      : undefined;
  return (
    connection?.saveData === true ||
    connection?.effectiveType === 'slow-2g' ||
    connection?.effectiveType === '2g'
  );
}
/** Upper bound on unread raw bytes buffered ahead of the decoder under Save-Data / 2G or before format is known. */
const MAX_UNCACHED_AHEAD_BYTES = 2 * 1024 * 1024;
/**
 * Audio buffered ahead of the decoder for a file too large to cache whole (the hls.js default),
 * so network hiccups do not stall playback.
 */
const FORWARD_BUFFER_SECONDS = 30;
/** Largest share of the cache budget the forward buffer may occupy. */
const FORWARD_BUFFER_CACHE_SHARE = 0.25;
/** Minimum buffered seconds ahead of a seek target before using the short cached-seek cushion. */
const CACHED_SEEK_MIN_AHEAD_SECONDS = 1.5;
/**
 * Cached audio, in seconds ahead of the decoder, below which a large file reopens the network.
 * Seeking back into (or restarting over) a cached region defers its Range request until then.
 * The decoder itself already runs up to HIGH_WATER_SECONDS ahead of playback, so playback keeps
 * roughly RESUME_AHEAD_SECONDS + HIGH_WATER_SECONDS of headroom to cover CDN first-byte latency.
 */
const RESUME_AHEAD_SECONDS = 4;
/**
 * Largest cached slice handed to the decoder per step. Merged cache parts can span megabytes
 * (tens of seconds of audio); reading them whole would bypass decode backpressure, flood the
 * worklet queue, and run the read position straight to the cached end.
 */
const MAX_DECODE_SLICE_BYTES = 64 * 1024;

function capDecodeSlice(bytes: Uint8Array): Uint8Array {
  return bytes.byteLength > MAX_DECODE_SLICE_BYTES
    ? bytes.subarray(0, MAX_DECODE_SLICE_BYTES)
    : bytes;
}
/** Maximum byte gap over which a seek reuses an active sequential download instead of issuing a Range request. */
const RANGE_SEEK_REUSE_BYTES = 256 * 1024;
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
  /** Set when the connection stopped because the following bytes are already cached. */
  skippedCached?: boolean;
  /** Set when a bounded Range chunk finished cleanly before EOF. */
  chunkCompleted?: boolean;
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
  private foreground: boolean;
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
  /** Stream generation currently owned by `this.decoder` (allows safe `reset()` reuse across seeks). */
  private decoderGen = 0;
  private decoderError?: unknown;
  private decoderReconfiguring = false;
  private resampler: StreamingResampler | null = null;
  private format: AudioFormat | null = null;

  /** Confirmed uncompressed representation length (from 206 Content-Range, identity 200, or EOF). */
  private confirmedLength?: number;
  /** Unconfirmed wire Content-Length from a 200 response without explicit Content-Encoding. */
  private wireContentLength?: number;
  private transparentCompression = false;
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
  private readonly cache: SongCache;
  private readonly diskCache?: ChunkDiskCache;
  private readonly cacheKey: string;
  private cacheVersion = 0;
  private etag?: string;
  /** True once at least one server response in this session confirmed ETag & length for disk-cache lookup. */
  private networkValidated = false;
  /** True once the listener has actively played past {@link DISK_PERSIST_AFTER_SECONDS} or seeked. */
  private diskPersistCommitted = false;
  private cachePin?: CachePin;
  private cacheUnsubscribe?: () => void;
  private downloadHandle?: ActiveDownloadHandle;
  private overflowPart?: { start: number; bytes: Uint8Array };
  private downloadActive = false;
  private downloadPosition = 0;
  private downloadReachedEof = false;
  private downloadEofOffset = 0;
  private downloadError?: unknown;
  private versionRestarts = 0;
  private tailTransportError?: unknown;
  private decodeOffset = 0;
  private pendingVersionReseek?: number;
  private emittedToCallback = false;

  private prebuffer: Float32Array[][] = [];
  private prebufferedFrames = 0;
  /** True when `prebuffer` holds unresampled source-rate stereo chunks for seamless resampler handoff. */
  private prebufferRaw = false;
  /** False once a mid-preload rate change forced eager resampling into target-rate chunks. */
  private canDeferPreloadResample = true;
  /** True when a preloaded stream reached EOF before activation and still owes a final resampler flush. */
  private pendingResamplerFlush = false;
  private decodeWakeResolver: (() => void) | null = null;
  private downloadWakeResolver: (() => void) | null = null;
  private dataWakeResolver: (() => void) | null = null;

  /** Actual decoded PCM sample rate (may differ from container `format.sampleRate`, e.g. HE-AAC SBR 2x). */
  private pcmSampleRate = 0;
  /** Trailing padding trim in decoded PCM sample units (scaled alongside `pcmSampleRate`). */
  private pcmTrimEnd = 0;
  private decodedSourceFrames = 0;
  private contiguousDecodedFrames = 0;
  private decodingFromStart = true;
  private emittedOutputFrames = 0;
  private trimStartRemaining = 0;
  private trimEndWindow: Float32Array[][] = [];
  private trimEndWindowFrames = 0;
  private hasProducedAudio = false;
  private exactDurationConfirmed = false;
  private syncedDemuxerFormat: AudioFormat | null = null;
  private lastProgressTime = 0;
  private lastProgressComplete = false;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private readyResolve!: () => void;
  private readyReject!: (error: unknown) => void;
  readonly ready: Promise<void>;

  constructor(
    url: string,
    targetSampleRate: number,
    mode: 'active' | 'preload',
    callbacks: TrackStreamCallbacks,
    foreground = mode === 'active',
    sharedCache?: SongCache,
    diskCache?: ChunkDiskCache,
  ) {
    this.url = url;
    this.cacheKey = url;
    this.cache = sharedCache ?? new SongCache();
    this.diskCache = diskCache;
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

  /** Whether enough audio ahead of the decoder is already present in local RAM or L2 disk cache. */
  get isAheadCached(): boolean {
    if (this.isAtEof(this.decodeOffset)) return true;
    const aheadBytes = this.contiguousAvailableEnd(this.decodeOffset) - this.decodeOffset;
    const minLocalBytes = Math.min(MAX_UNCACHED_AHEAD_BYTES, this.resumeAheadBytes());
    if (aheadBytes >= minLocalBytes) return true;
    return this.hasDiskCacheAt(this.decodeOffset);
  }

  private hasDiskCacheAt(offset: number): boolean {
    const total = this.confirmedLength;
    if (
      !this.diskCache ||
      !this.networkValidated ||
      !this.etag ||
      total === undefined ||
      total <= 0 ||
      this.acceptRanges === false
    ) {
      return false;
    }
    const canon = canonicalChunkFor(offset, total);
    return canon !== null && this.diskCache.hasKnown(this.etag, total, canon[0], canon[1]);
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== undefined) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
  }

  private emitProgress(force = false): void {
    const fmt = this.format;
    if (!fmt || this.aborted) return;
    const secs = this.bufferedSeconds;
    const dur = fmt.duration ?? 0;
    const complete = dur > 0 && secs >= dur;
    if (!force && complete && this.lastProgressComplete) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && !complete && complete === this.lastProgressComplete) {
      const elapsed = now - this.lastProgressTime;
      if (elapsed < PROGRESS_THROTTLE_MS) {
        if (this.progressTimer === undefined) {
          this.progressTimer = setTimeout(() => {
            this.progressTimer = undefined;
            this.emitProgress(true);
          }, PROGRESS_THROTTLE_MS - elapsed);
        }
        return;
      }
    }
    this.clearProgressTimer();
    this.lastProgressTime = now;
    this.lastProgressComplete = complete;
    this.callbacks.onProgress(secs);
  }

  get bufferedSeconds(): number {
    const downloaded = this.downloadedSeconds();
    if (downloaded > 0) return downloaded;
    const fmt = this.format;
    if (!fmt || !this.decodingFromStart || this.contiguousAvailableEnd(0) < this.decodeOffset) {
      return 0;
    }
    const rate = this.pcmSampleRate || fmt.sampleRate;
    return this.contiguousDecodedFrames / rate;
  }

  /**
   * All cached `[startSeconds, endSeconds]` intervals currently available in memory.
   * Exposes sparse seek regions so the progress bar reflects every buffered segment
   * instead of staying pinned to the prefix touching byte 0.
   */
  get bufferedRanges(): Array<readonly [number, number]> {
    const fmt = this.format;
    const duration = fmt?.duration;
    if (!fmt || !duration || duration <= 0) {
      const fallback = this.bufferedSeconds;
      return fallback > 0 ? [[0, fallback]] : [];
    }
    const ver = this.expectedCacheVersion();
    const confirmed = this.knownLength();
    if (
      (this.downloadReachedEof && this.contiguousAvailableEnd(0) >= this.downloadEofOffset) ||
      (confirmed !== undefined && this.cache.hasComplete(this.cacheKey, confirmed, ver))
    ) {
      return [[0, duration]];
    }
    const byteRanges = this.cache.getRanges(this.cacheKey, ver);
    const ov = this.overflowPart;
    const mergedBytes: Array<[number, number]> = byteRanges.map(([s, e]) => [s, e]);
    if (ov && ov.bytes.byteLength > 0) {
      const ovStart = ov.start;
      const ovEnd = ov.start + ov.bytes.byteLength;
      mergedBytes.push([ovStart, ovEnd]);
      mergedBytes.sort((a, b) => a[0] - b[0]);
      const compact: Array<[number, number]> = [];
      for (const [s, e] of mergedBytes) {
        const last = compact[compact.length - 1];
        if (last && s <= last[1]) {
          if (e > last[1]) last[1] = e;
        } else {
          compact.push([s, e]);
        }
      }
      mergedBytes.length = 0;
      mergedBytes.push(...compact);
    }
    const est = this.estimatedLength();
    const toSeconds = (byteOffset: number, isEnd: boolean): number | null => {
      if (est && est > 0) {
        if (!isEnd && byteOffset <= fmt.dataOffset) return 0;
        if (isEnd && byteOffset >= est) return duration;
        return Math.min(duration, Math.max(0, (byteOffset / est) * duration));
      }
      if (fmt.byteRate && fmt.byteRate > 0) {
        if (byteOffset <= fmt.dataOffset) return 0;
        return Math.min(duration, Math.max(0, (byteOffset - fmt.dataOffset) / fmt.byteRate));
      }
      return null;
    };
    const timeRanges: Array<[number, number]> = [];
    for (const [bStart, bEnd] of mergedBytes) {
      const s = toSeconds(bStart, false);
      const e = toSeconds(bEnd, true);
      if (s === null || e === null || e <= s) continue;
      const last = timeRanges[timeRanges.length - 1];
      if (last && s <= last[1] + 0.05) {
        if (e > last[1]) last[1] = e;
      } else {
        timeRanges.push([s, e]);
      }
    }
    if (timeRanges.length > 0) return timeRanges;
    const fallback = this.bufferedSeconds;
    return fallback > 0 ? [[0, fallback]] : [];
  }

  private expectedCacheVersion(): number | undefined {
    return this.cacheVersion > 0 ? this.cacheVersion : undefined;
  }

  /** EOF as recorded in the cache, or the confirmed length before `markEof` has run. */
  private reachesKnownEnd(offset: number): boolean {
    const length = this.knownLength();
    return this.isAtEof(offset) || (length !== undefined && offset >= length);
  }

  private knownLength(): number | undefined {
    return (
      this.confirmedLength ??
      this.cache.getMeta(this.cacheKey, this.expectedCacheVersion())?.contentLength
    );
  }

  private estimatedLength(): number | undefined {
    const confirmed = this.knownLength();
    if (confirmed !== undefined) return confirmed;
    if (this.transparentCompression) return undefined;
    if (this.wireContentLength !== undefined) return this.wireContentLength;
    const meta = this.cache.getMeta(this.cacheKey, this.expectedCacheVersion());
    return meta?.transparentCompression ? undefined : meta?.wireContentLength;
  }

  private demuxerLengthFor(kind: ContainerKind): number | undefined {
    return kind === 'wav' ? this.knownLength() : this.estimatedLength();
  }

  private downloadedSeconds(): number {
    const fmt = this.format;
    if (!fmt?.duration || fmt.duration <= 0) return 0;
    const ver = this.expectedCacheVersion();
    const confirmed = this.knownLength();
    if (
      (this.downloadReachedEof && this.contiguousAvailableEnd(0) >= this.downloadEofOffset) ||
      (confirmed !== undefined && this.cache.hasComplete(this.cacheKey, confirmed, ver))
    ) {
      return fmt.duration;
    }
    const est = this.estimatedLength();
    const end = this.contiguousAvailableEnd(0);
    if (est && est > 0) {
      // Single-bar UI starts at 0: only report contiguous downloaded bytes from offset 0
      // so an uncached gap before a Range seek is never painted as buffered.
      return Math.min(fmt.duration, (end / est) * fmt.duration);
    }
    if (fmt.byteRate && fmt.byteRate > 0 && end > fmt.dataOffset) {
      const seconds = (end - fmt.dataOffset) / fmt.byteRate;
      return Math.min(fmt.duration, seconds);
    }
    return 0;
  }

  private readCachedSlice(offset: number): Uint8Array | null {
    const fromCache = this.cache.readSlice(this.cacheKey, offset, this.expectedCacheVersion());
    if (fromCache) return capDecodeSlice(fromCache);
    const ov = this.overflowPart;
    if (ov && offset >= ov.start && offset < ov.start + ov.bytes.byteLength) {
      const inner = offset - ov.start;
      return capDecodeSlice(inner > 0 ? ov.bytes.subarray(inner) : ov.bytes);
    }
    return null;
  }

  private contiguousAvailableEnd(fromOffset: number): number {
    const ver = this.expectedCacheVersion();
    let end = this.cache.contiguousEnd(this.cacheKey, fromOffset, ver);
    const ov = this.overflowPart;
    if (ov && ov.start <= end && ov.start + ov.bytes.byteLength > end) {
      end = ov.start + ov.bytes.byteLength;
      end = this.cache.contiguousEnd(this.cacheKey, end, ver);
    }
    return end;
  }

  /**
   * Whether to download the rest of the file to EOF so the progress bar fills to 100% and
   * later seeks hit RAM: true for active playback whenever the file fits within
   * {@link FILL_CACHE_SHARE} of the cache budget and data saving is off.
   */
  private shouldFill(): boolean {
    if (this.mode !== 'active' || prefersReducedData()) return false;
    const estLength = this.estimatedLength();
    return (
      estLength !== undefined && estLength <= Math.floor(this.cache.maxBytes * FILL_CACHE_SHARE)
    );
  }

  /**
   * Unread bytes to keep ahead of the decoder for files too large to cache whole:
   * {@link FORWARD_BUFFER_SECONDS} bounded by the cache, or a compact window under Save-Data / 2G.
   */
  private forwardBufferBytes(): number {
    if (this.mode !== 'active' || prefersReducedData()) {
      return MAX_UNCACHED_AHEAD_BYTES;
    }
    const duration = this.format?.duration;
    const estLength = this.estimatedLength();
    if (!duration || duration <= 0 || !estLength) return MAX_UNCACHED_AHEAD_BYTES;
    const target = (estLength / duration) * FORWARD_BUFFER_SECONDS;
    const ceiling = Math.floor(this.cache.maxBytes * FORWARD_BUFFER_CACHE_SHARE);
    return Math.max(MAX_UNCACHED_AHEAD_BYTES, Math.min(target, ceiling));
  }

  /** Bytes covering {@link RESUME_AHEAD_SECONDS} of audio, or a conservative default before the format is known. */
  private resumeAheadBytes(): number {
    const duration = this.format?.duration;
    const estLength = this.estimatedLength();
    if (duration && duration > 0 && estLength) {
      return (estLength / duration) * RESUME_AHEAD_SECONDS;
    }
    return MAX_UNCACHED_AHEAD_BYTES;
  }

  /** Whether enough cached audio lies ahead of `readPos` to postpone reopening the network. */
  private canDeferDownload(readPos: number, cachedEnd: number): boolean {
    return !this.shouldFill() && cachedEnd - readPos > this.resumeAheadBytes();
  }

  /**
   * Reopen the network once the decoder nears the end of the cached run, instead of on every
   * seek or restart. Otherwise each seek back into cached audio issues a Range request, and
   * alternating far seeks abort and reopen downloads on every move.
   */
  private maybeResumeDownload(readPos: number): void {
    if (this.aborted || this.failed || this.downloadActive || this.downloadError !== undefined) {
      return;
    }
    const cachedEnd = this.contiguousAvailableEnd(readPos);
    if (this.isAtEof(cachedEnd) || this.canDeferDownload(readPos, cachedEnd)) return;
    if (this.isOffsetCoveredByDownload(cachedEnd, this.rangeReuseDistance())) return;
    this.downloadReachedEof = false;
    void this.runDownload(++this.downloadGen, cachedEnd);
  }

  private rangeReuseDistance(): number {
    return this.acceptRanges === false ? Number.POSITIVE_INFINITY : RANGE_SEEK_REUSE_BYTES;
  }

  /**
   * Whether a file whose total length is already known from the initial 2 MiB probe is small
   * enough to fetch its entire remainder in one Range request: true for foreground playback
   * (including the brief worklet-setup phase before promotion) whenever data saving is off,
   * the file fits inside the RAM fill budget, and it stays below the L2 disk-cache threshold
   * (so aligned 4 MiB chunks provide no disk-cache reuse benefit).
   */
  private shouldFetchRemainderWhole(known: number): boolean {
    if ((!this.foreground && this.mode !== 'active') || prefersReducedData()) return false;
    if (known > Math.floor(this.cache.maxBytes * FILL_CACHE_SHARE)) return false;
    const diskThreshold = this.diskCache?.minFileBytes ?? DEFAULT_MIN_DISK_FILE_BYTES;
    return known < diskThreshold;
  }

  /**
   * Exclusive end byte for the next bounded Range request starting at `startOffset`:
   * - Byte 0 (and background next-track preloads) request a compact 2 MiB window so fast skips
   *   and preloads never transfer tens of megabytes in the background.
   * - Once the initial 2 MiB probe learns the total length, small RAM-only files (under the
   *   L2 disk-cache threshold and fitting inside the RAM fill budget) fetch their remainder in
   *   a single Range request to cut extra RTTs.
   * - Larger files (eligible for L2 disk caching or exceeding the RAM fill budget) snap their
   *   end onto the 4 MiB chunk grid (at least 2 MiB wide) so each completed 206 chunk stays
   *   clean, aligned, and disk-cache reusable.
   * - Always clamped to the start of any already-cached bytes ahead and the known file length
   *   so bytes are never requested twice.
   */
  private nextRangeEnd(startOffset: number): number {
    const known = this.knownLength();
    const isForeground = this.foreground || this.mode === 'active';
    let targetEnd: number;
    if (startOffset === 0 || !isForeground) {
      targetEnd = startOffset + INITIAL_RANGE_BYTES;
    } else if (known !== undefined && this.shouldFetchRemainderWhole(known)) {
      targetEnd = known;
    } else {
      const minEnd = startOffset + MIN_RANGE_CHUNK_BYTES;
      targetEnd = Math.ceil(minEnd / RANGE_CHUNK_BYTES) * RANGE_CHUNK_BYTES;
    }
    const nextCached = this.cache.nextCachedStart(
      this.cacheKey,
      startOffset,
      this.expectedCacheVersion(),
    );
    if (nextCached !== undefined && nextCached > startOffset) {
      targetEnd = Math.min(targetEnd, nextCached);
    }
    if (known !== undefined && known > startOffset) {
      targetEnd = Math.min(targetEnd, known);
    }
    return Math.max(startOffset + 1, targetEnd);
  }

  private downloadCovers(offset: number, maxDistance = Number.POSITIVE_INFINITY): boolean {
    if (!this.downloadActive) return false;
    return this.downloadPosition <= offset && offset - this.downloadPosition <= maxDistance;
  }

  private isOffsetCoveredByDownload(
    offset: number,
    maxDistance = Number.POSITIVE_INFINITY,
  ): boolean {
    if (this.downloadCovers(offset, maxDistance)) return true;
    return this.cache.hasCoveringDownload(
      this.cacheKey,
      offset,
      this.expectedCacheVersion(),
      maxDistance,
    );
  }

  private unregisterDownloadHandle(): void {
    if (this.downloadHandle) {
      this.cache.unregisterDownload(this.downloadHandle);
      this.downloadHandle = undefined;
    }
  }

  private acquireCacheHandles(): void {
    this.cachePin = this.cache.pin(this.cacheKey, 0);
    this.cacheUnsubscribe = this.cache.subscribe(this.cacheKey, () => {
      this.emitProgress();
      this.wakeData();
    });
  }

  private releaseCacheHandles(): void {
    this.unregisterDownloadHandle();
    if (this.cachePin) {
      this.cache.unpin(this.cachePin);
      this.cachePin = undefined;
    }
    if (this.cacheUnsubscribe) {
      this.cacheUnsubscribe();
      this.cacheUnsubscribe = undefined;
    }
    this.overflowPart = undefined;
  }

  private reseekPositionForVersionChange(): number | undefined {
    if (!this.format || this.decodedSourceFrames <= 0) return this.pendingVersionReseek;
    // A preloaded track has not started sounding yet; after a version change, decode it from 0.
    if (this.mode === 'preload') return this.pendingVersionReseek;
    if (this.mode === 'active' && this.callbacks.getPlaybackTime) {
      const heard = this.callbacks.getPlaybackTime();
      if (Number.isFinite(heard) && heard >= 0) return heard;
    }
    return this.decodedSourceFrames / this.format.sampleRate;
  }

  /**
   * When the server serves a new version of the same URL (ETag or Content-Length changed),
   * discard all old decode/download state so bytes from two versions never splice together,
   * then restart cleanly from byte 0 and re-seek to the previous playback position if needed.
   */
  private restartForVersionChange(newVersion: number, reseekSeconds?: number): void {
    if (this.aborted || this.failed) return;
    if (++this.versionRestarts > 2) {
      const err = new UnsupportedStreamError('Server returned inconsistent resource versions');
      this.failed = true;
      ++this.streamGen;
      this.stopDownload();
      this.abortDecodeController();
      this.closeDecoder();
      this.releaseCacheHandles();
      this.readyReject(err);
      this.callbacks.onError(err);
      return;
    }
    this.cacheVersion = newVersion;
    const dGen = ++this.downloadGen;
    this.downloadActive = false;
    this.unregisterDownloadHandle();
    if (this.downloadController) {
      this.downloadController.abort();
      this.downloadController = undefined;
    }
    const sGen = ++this.streamGen;
    this.abortDecodeController();
    this.closeDecoder();
    this.demuxer = null;
    this.container = undefined;
    this.decoderDelay = 0;
    this.decoderConfigVerified = false;
    this.format = null;
    this.syncedDemuxerFormat = null;
    this.exactDurationConfirmed = false;
    this.clearProgressTimer();
    this.lastProgressTime = 0;
    this.lastProgressComplete = false;
    this.resampler = null;
    this.pcmSampleRate = 0;
    this.pcmTrimEnd = 0;
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.prebufferRaw = false;
    this.canDeferPreloadResample = true;
    this.pendingResamplerFlush = false;
    this.trimStartRemaining = 0;
    this.trimEndWindow = [];
    this.trimEndWindowFrames = 0;
    this.overflowPart = undefined;
    this.downloadReachedEof = false;
    this.downloadEofOffset = 0;
    this.downloadError = undefined;
    this.tailTransportError = undefined;
    this.decodeOffset = 0;
    this.decodedSourceFrames = 0;
    this.contiguousDecodedFrames = 0;
    this.decodingFromStart = true;
    this.emittedOutputFrames = 0;
    if (this.cachePin) this.cachePin.readPos = 0;
    const hadEmitted = this.emittedToCallback;
    this.emittedToCallback = false;
    this.pendingVersionReseek =
      reseekSeconds !== undefined && reseekSeconds > 0 ? reseekSeconds : this.pendingVersionReseek;

    const meta = this.cache.getMeta(this.cacheKey, newVersion);
    this.confirmedLength = meta?.contentLength;
    this.transparentCompression = Boolean(meta?.transparentCompression);
    this.wireContentLength = this.transparentCompression ? undefined : meta?.wireContentLength;
    this.contentType = meta?.contentType ?? '';
    this.acceptRanges = meta?.acceptRanges;
    this.resolvedUrl = meta?.resolvedUrl;
    this.etag = meta?.etag;
    this.networkValidated = Boolean(meta?.etag && this.contiguousAvailableEnd(0) > 0);
    this.diskPersistCommitted = false;

    if (hadEmitted && this.mode === 'active') {
      this.callbacks.onReset?.(this.pendingVersionReseek ?? 0);
    }

    this.wakeAll();
    queueMicrotask(() => {
      if (this.aborted || this.failed || sGen !== this.streamGen) return;
      const cachedEnd = this.contiguousAvailableEnd(0);
      const latestMeta = this.cache.getMeta(this.cacheKey, newVersion);
      const eofBound =
        latestMeta?.eofOffset ?? (latestMeta?.complete ? latestMeta.contentLength : undefined);
      if (eofBound !== undefined && cachedEnd >= eofBound) {
        this.downloadReachedEof = true;
        this.downloadEofOffset = eofBound;
      } else if (!this.cache.hasCoveringDownload(this.cacheKey, cachedEnd, newVersion)) {
        void this.runDownload(
          dGen,
          cachedEnd > 0 && latestMeta?.acceptRanges === true ? cachedEnd : 0,
        );
      }
      void this.runDecode(sGen, null);
    });
  }

  start(): void {
    if (this.started || this.aborted) return;
    this.started = true;
    const existingVer = this.cache.getVersion(this.cacheKey);
    if (existingVer > 0) this.cacheVersion = existingVer;
    this.acquireCacheHandles();

    const meta = this.cache.getMeta(this.cacheKey, this.expectedCacheVersion());
    if (meta) {
      if (meta.contentLength !== undefined) this.confirmedLength = meta.contentLength;
      this.transparentCompression = Boolean(meta.transparentCompression);
      if (!this.transparentCompression && meta.wireContentLength !== undefined) {
        this.wireContentLength = meta.wireContentLength;
      }
      if (meta.contentType) this.contentType = meta.contentType;
      if (meta.acceptRanges !== undefined) this.acceptRanges = meta.acceptRanges;
      if (meta.resolvedUrl !== undefined) this.resolvedUrl = meta.resolvedUrl;
      if (meta.etag !== undefined) this.etag = meta.etag;
    }

    const cachedEnd = this.contiguousAvailableEnd(0);
    if (cachedEnd > 0 && meta?.etag) {
      // Prefix was already verified against the server earlier in this page session.
      this.networkValidated = true;
    }
    const eofBound = meta?.eofOffset ?? (meta?.complete ? meta.contentLength : undefined);
    if (eofBound !== undefined && cachedEnd >= eofBound) {
      // Entire track is already present in the shared SongCache (e.g. loop:'one' or recent rewind).
      this.downloadReachedEof = true;
      this.downloadEofOffset = eofBound;
    } else if (
      this.cache.hasCoveringDownload(this.cacheKey, cachedEnd, this.expectedCacheVersion())
    ) {
      // A peer stream for the same URL (e.g. loop:'one') is already downloading toward `cachedEnd`.
    } else if (cachedEnd > 0 && meta?.acceptRanges === true) {
      // A cached prefix (e.g. a preload of a recently played track) starts from memory;
      // the decode loop reopens the network once it nears the cached end.
      if (!this.canDeferDownload(0, cachedEnd)) {
        void this.runDownload(++this.downloadGen, cachedEnd);
      }
    } else {
      void this.runDownload(++this.downloadGen, 0);
    }
    void this.runDecode(++this.streamGen, null);
  }

  setCallbacks(callbacks: TrackStreamCallbacks): void {
    this.callbacks = callbacks;
  }

  canAdoptResampler(resampler: StreamingResampler): boolean {
    return Boolean(
      this.mode === 'preload' &&
        !this.aborted &&
        !this.failed &&
        this.resampler &&
        !this.resampler.isPassthrough &&
        this.canDeferPreloadResample &&
        (this.prebufferRaw || this.prebuffer.length === 0) &&
        resampler.sourceRate === this.resampler.sourceRate &&
        resampler.targetRate === this.resampler.targetRate &&
        resampler.channels === this.resampler.channels,
    );
  }

  /**
   * Peek up to `neededFrames` leading raw source-rate stereo samples from a preloaded stream
   * so the predecessor can finish emitting its own final resampled samples under its own trackId.
   */
  peekLeadingPcm(neededFrames: number): Float32Array[] | null {
    if (!this.prebufferRaw || this.prebuffer.length === 0 || neededFrames <= 0) return null;
    const chCount = this.resampler?.channels ?? this.prebuffer[0]?.length ?? 0;
    if (chCount === 0) return null;
    let available = 0;
    for (const chunk of this.prebuffer) {
      available += chunk[0]?.length ?? 0;
      if (available >= neededFrames) break;
    }
    if (available < neededFrames && !this.finished) return null;
    const take = Math.min(available, neededFrames);
    const out: Float32Array[] = [];
    for (let c = 0; c < chCount; c++) out.push(new Float32Array(take));
    let written = 0;
    for (const chunk of this.prebuffer) {
      const len = chunk[0]?.length ?? 0;
      const copy = Math.min(len, take - written);
      if (copy <= 0) break;
      if (chunk.length !== chCount) return null;
      for (let c = 0; c < chCount; c++) {
        out[c].set(chunk[c].subarray(0, copy), written);
      }
      written += copy;
      if (written >= take) break;
    }
    return out;
  }

  /**
   * Promote a preloading stream into active worklet output: flushes any
   * prebuffered PCM immediately (optionally adopting the predecessor's live FIR
   * resampler state for seamless album boundaries), notifies end if already
   * complete, and wakes the network reader to continue streaming progressively.
   */
  /** Mark a background-preloaded stream as foreground before it finishes activating. */
  promoteForeground(): void {
    this.foreground = true;
  }

  activate(inheritedResampler?: StreamingResampler): void {
    this.foreground = true;
    if (this.mode === 'active') {
      this.wake();
      return;
    }
    if (inheritedResampler && this.canAdoptResampler(inheritedResampler)) {
      this.resampler = inheritedResampler;
    }
    const rawPrebuffer = this.prebufferRaw;
    this.prebufferRaw = false;
    this.mode = 'active';
    this.pausedByUser = false;
    while (this.prebuffer.length > 0) {
      const chunk = this.prebuffer.shift();
      if (!chunk) break;
      const outChunk = rawPrebuffer && this.resampler ? this.resampler.process(chunk) : chunk;
      const frames = outChunk[0]?.length ?? 0;
      if (frames > 0) {
        if (rawPrebuffer) this.emittedOutputFrames += frames;
        this.emittedToCallback = true;
        this.callbacks.onPcm(outChunk, frames);
      }
    }
    this.prebufferedFrames = 0;
    if (this.finished) {
      if (this.pendingResamplerFlush) {
        this.pendingResamplerFlush = false;
        const handedOff = Boolean(
          this.resampler &&
            !this.resampler.isPassthrough &&
            this.callbacks.takeResampler?.(this.resampler),
        );
        if (!handedOff) {
          const tail = this.resampler?.flush();
          if (tail && (tail[0]?.length ?? 0) > 0) {
            const outFrames = tail[0].length;
            this.emittedOutputFrames += outFrames;
            this.emittedToCallback = true;
            this.callbacks.onPcm(tail, outFrames);
          }
        }
      }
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
    const seekLengthHint = this.container === 'wav' ? this.knownLength() : this.estimatedLength();
    const plan = demuxer.seekPlan(targetSeconds, seekLengthHint);
    if (!plan) return null;

    // Seeking signals active engagement with this track, unlocking L2 disk persistence.
    if (!this.diskPersistCommitted && this.mode === 'active') {
      this.diskPersistCommitted = true;
      this.persistAllCachedCanonicalChunks();
    }

    const gen = ++this.streamGen;
    this.pendingVersionReseek = undefined;
    this.abortDecodeController();
    this.resetDecoder();
    this.resampler?.reset();
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.prebufferRaw = false;
    this.canDeferPreloadResample = true;
    this.pendingResamplerFlush = false;
    this.trimEndWindow = [];
    this.trimEndWindowFrames = 0;
    this.finished = false;
    this.failed = false;
    // A failure released the pin and subscription; a seek that revives the stream needs them back.
    if (!this.cacheUnsubscribe) this.acquireCacheHandles();

    const pcmScale =
      this.pcmSampleRate > 0 && fmt.sampleRate > 0 ? this.pcmSampleRate / fmt.sampleRate : 1;
    const actualStartSample = Math.max(0, plan.targetSample);
    this.trimStartRemaining =
      Math.round(Math.max(0, plan.targetSample - plan.streamSample) * pcmScale) + this.decoderDelay;
    this.decodedSourceFrames = Math.round(actualStartSample * pcmScale);
    this.decodingFromStart = plan.byteOffset <= fmt.dataOffset && actualStartSample === 0;
    this.contiguousDecodedFrames = 0;
    this.emittedOutputFrames = Math.round(
      (actualStartSample * this.targetSampleRate) / fmt.sampleRate,
    );
    demuxer.resetForSeek(plan);

    const confirmedLength = this.knownLength();
    const meta = this.cache.getMeta(this.cacheKey, this.expectedCacheVersion());
    const eofBound = confirmedLength ?? meta?.eofOffset;
    const exactTotalFrames =
      this.container !== 'mp3' || this.exactDurationConfirmed ? fmt.totalFrames : undefined;
    const isEof =
      (eofBound !== undefined && plan.byteOffset >= eofBound) ||
      (exactTotalFrames !== undefined &&
        exactTotalFrames > 0 &&
        plan.targetSample >= exactTotalFrames);
    const cachedEnd = this.contiguousAvailableEnd(plan.byteOffset);
    const hasCompleteTail =
      (eofBound !== undefined && cachedEnd >= eofBound) ||
      (this.downloadReachedEof && cachedEnd >= this.downloadEofOffset);
    const aheadBytes = Math.max(0, cachedEnd - plan.byteOffset);
    const overshootSeconds = Math.max(0, (plan.targetSample - plan.streamSample) / fmt.sampleRate);
    const estLength = this.estimatedLength();
    const minAheadBytes =
      estLength && fmt.duration && fmt.duration > 0
        ? (estLength / fmt.duration) * (overshootSeconds + CACHED_SEEK_MIN_AHEAD_SECONDS)
        : Number.POSITIVE_INFINITY;
    const cached =
      isEof ||
      hasCompleteTail ||
      aheadBytes >= minAheadBytes ||
      this.hasDiskCacheAt(plan.byteOffset);
    this.clearProgressTimer();
    this.lastProgressTime = 0;
    this.lastProgressComplete = false;

    const maxReuseDistance = this.rangeReuseDistance();
    const downloadCoversGap =
      this.isOffsetCoveredByDownload(cachedEnd, maxReuseDistance) ||
      (this.downloadActive && this.acceptRanges === false && plan.byteOffset === 0);

    if (!isEof && !hasCompleteTail && !downloadCoversGap) {
      this.stopDownload();
      this.overflowPart = undefined;
      this.downloadError = undefined;
    }

    this.decodeOffset = plan.byteOffset;
    if (this.cachePin) this.cachePin.readPos = plan.byteOffset;
    this.wakeAll();

    // Always start after the current turn so AlbumAudio can update workletId and
    // reset the worklet before an immediate EOF seek can invoke onEnd().
    queueMicrotask(() => {
      if (this.aborted || gen !== this.streamGen) return;
      if (!isEof && !hasCompleteTail) {
        if (!downloadCoversGap) {
          const resumeAt = this.contiguousAvailableEnd(plan.byteOffset);
          const stillIncomplete = eofBound === undefined || resumeAt < eofBound;
          if (stillIncomplete && !this.canDeferDownload(plan.byteOffset, resumeAt)) {
            void this.runDownload(++this.downloadGen, resumeAt);
          }
        } else if (this.downloadError !== undefined) {
          this.downloadError = undefined;
          void this.runDownload(++this.downloadGen, this.contiguousAvailableEnd(plan.byteOffset));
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
    this.clearProgressTimer();
    this.stopDownload();
    this.abortDecodeController();
    this.closeDecoder();
    this.prebuffer = [];
    this.prebufferedFrames = 0;
    this.prebufferRaw = false;
    this.canDeferPreloadResample = true;
    this.pendingResamplerFlush = false;
    this.releaseCacheHandles();
    if (!this.hasProducedAudio) {
      this.readyReject(new DOMException('Aborted', 'AbortError'));
    }
    this.wakeAll();
  }

  private stopDownload(): void {
    ++this.downloadGen;
    this.downloadActive = false;
    this.unregisterDownloadHandle();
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

  private resetDecoder(): void {
    if (!this.decoder) return;
    if (this.decoder.state === 'closed') {
      this.decoder = null;
      return;
    }
    try {
      this.decoder.reset();
    } catch {
      this.closeDecoder();
    }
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
    this.decoderGen = 0;
    this.decoderError = undefined;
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
    if (this.overflowPart) {
      return this.decodeOffset < this.overflowPart.start + this.overflowPart.bytes.byteLength;
    }
    if (this.mode === 'preload') {
      return this.prebufferedFrames >= Math.ceil(PRELOAD_BUFFER_SECONDS * this.targetSampleRate);
    }
    if (this.pausedByUser && this.hasProducedAudio) return true;
    // Once the listener is committed, a file that fits downloads to the end so the progress bar
    // fills and later seeks hit RAM with zero CDN round-trips. While the worklet still needs to
    // build a healthy playback cushion, yield background filling once enough bytes sit ahead of
    // the decoder so multi-chunk downloads / L2 disk reloads never starve playback startup.
    if (this.shouldFill()) {
      if (this.finished) return false;
      const lowWaterFrames = Math.ceil(LOW_WATER_SECONDS * this.targetSampleRate);
      if (!this.hasProducedAudio || this.callbacks.getQueuedFrames() < lowWaterFrames) {
        const unreadBytes = this.contiguousAvailableEnd(this.decodeOffset) - this.decodeOffset;
        const decodeReserve = Math.max(MAX_UNCACHED_AHEAD_BYTES, this.resumeAheadBytes());
        if (unreadBytes >= decodeReserve) return true;
      }
      return false;
    }
    const unreadBytes = this.contiguousAvailableEnd(this.decodeOffset) - this.decodeOffset;
    const aheadBytes = this.forwardBufferBytes();
    // Keep the whole forward buffer safe from LRU eviction, or it would be refetched.
    if (this.cachePin) this.cachePin.protectAhead = Math.max(DEFAULT_PROTECT_AHEAD, aheadBytes);
    if (unreadBytes >= aheadBytes) return true;
    // A committed listener fills the forward buffer even while the decoded queue is full.
    if (aheadBytes > MAX_UNCACHED_AHEAD_BYTES) return false;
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

  private async waitDownloadBackpressure(
    dGen: number,
    handle: ActiveDownloadHandle,
  ): Promise<void> {
    // Use the caller's own handle: a superseded download waking late must not touch the new one.
    try {
      while (!this.aborted && dGen === this.downloadGen && this.needsDownloadBackpressure()) {
        // A full preload has no consumer until its track starts, so another stream of the
        // same URL must not wait on it. Active streams drain, so their downloads still count.
        // Install the resolver before notifying: a listener may abort this stream synchronously.
        const woken = new Promise<void>((resolve) => {
          this.downloadWakeResolver = resolve;
        });
        this.cache.setDownloadStalled(handle, this.mode === 'preload');
        await woken;
      }
    } finally {
      this.cache.setDownloadStalled(handle, false);
    }
  }

  private isAtEof(offset: number): boolean {
    if (this.downloadReachedEof && offset >= this.downloadEofOffset) return true;
    const meta = this.cache.getMeta(this.cacheKey, this.expectedCacheVersion());
    if (meta?.eofOffset !== undefined && offset >= meta.eofOffset) return true;
    if (meta?.complete && meta.contentLength !== undefined && offset >= meta.contentLength) {
      return true;
    }
    return false;
  }

  private async waitForData(gen: number, offset: number): Promise<void> {
    while (
      !this.aborted &&
      gen === this.streamGen &&
      this.readCachedSlice(offset) === null &&
      !this.isAtEof(offset) &&
      this.downloadError === undefined &&
      this.isOffsetCoveredByDownload(offset)
    ) {
      await new Promise<void>((resolve) => {
        this.dataWakeResolver = resolve;
      });
    }
  }

  /**
   * Cache bytes a 200 response repeats before the requested offset. Without this, a server
   * that ignores Range leaves a permanent gap, and every later seek into it refetches from 0.
   */
  private cacheRepeatedBytes(offset: number, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    const ver = this.expectedCacheVersion();
    if (ver !== undefined && this.cache.getVersion(this.cacheKey) !== ver) return;
    this.cache.put(this.cacheKey, offset, bytes, ver);
  }

  private storeChunk(offset: number, chunk: Uint8Array, dGen: number): boolean {
    const ver = this.expectedCacheVersion();
    if (ver !== undefined && this.cache.getVersion(this.cacheKey) !== ver) {
      // Another stream bumped the cache version while this download was in flight.
      if (dGen === this.downloadGen) {
        this.restartForVersionChange(
          this.cache.getVersion(this.cacheKey),
          this.reseekPositionForVersionChange(),
        );
      }
      return false;
    }
    if (!this.cache.put(this.cacheKey, offset, chunk, ver)) {
      if (ver !== undefined && this.cache.getVersion(this.cacheKey) !== ver) {
        return false;
      }
      this.overflowPart = { start: offset, bytes: chunk.slice() };
      this.wakeData();
    }
    return true;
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
      if (!response.ok) {
        // Release the error body now so it does not hold the connection until GC.
        void response.body?.cancel().catch(() => {});
        throw new AudioHttpError(
          response.status,
          response.headers.get('content-range') ?? undefined,
        );
      }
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

  private async runDownload(dGen: number, startOffset: number, background = false): Promise<void> {
    const state: DownloadState = {
      startOffset,
      position: startOffset,
    };
    this.downloadActive = true;
    this.downloadPosition = startOffset;
    this.unregisterDownloadHandle();
    const dlHandle = this.cache.registerDownload(this.cacheKey, this.cacheVersion, startOffset);
    this.downloadHandle = dlHandle;
    let resumes = 0;
    try {
      for (;;) {
        const before = state.position;
        try {
          if (this.shouldFill() && this.needsDownloadBackpressure()) {
            await this.waitDownloadBackpressure(dGen, dlHandle);
            if (this.aborted || dGen !== this.downloadGen) return;
          }
          const diskHit = await this.tryReadDiskChunk(dGen, state, dlHandle);
          if (this.aborted || dGen !== this.downloadGen) return;
          if (diskHit) {
            if (!this.reachesKnownEnd(state.position)) {
              resumes = 0;
              await this.waitDownloadBackpressure(dGen, dlHandle);
              if (this.aborted || dGen !== this.downloadGen) return;
              // Yield a macrotask between L2 disk chunks so multi-chunk reloads never starve decoding.
              await this.delay(0);
              if (this.aborted || dGen !== this.downloadGen) return;
              continue;
            }
            this.downloadReachedEof = true;
            this.downloadEofOffset = state.position;
            if (state.position > 0) this.confirmedLength = state.position;
            const ver = this.expectedCacheVersion();
            this.cache.markEof(this.cacheKey, state.position, ver);
            this.emitProgress(true);
            this.wakeData();
            this.scheduleGapFill(dGen);
            return;
          }
          await this.readConnection(dGen, state, dlHandle);
          if (state.skippedCached || state.chunkCompleted) {
            state.skippedCached = false;
            state.chunkCompleted = false;
            if (this.aborted || dGen !== this.downloadGen) return;
            if (this.acceptRanges === true) {
              const cachedEnd = this.contiguousAvailableEnd(state.position);
              if (cachedEnd > state.position) {
                state.position = cachedEnd;
                this.downloadPosition = cachedEnd;
                dlHandle.position = cachedEnd;
              }
            }
            if (!this.reachesKnownEnd(state.position)) {
              // This connection made progress, so the next one gets a fresh resume budget.
              resumes = 0;
              // Pause cleanly between chunks (with no open HTTP socket) until playback needs more.
              await this.waitDownloadBackpressure(dGen, dlHandle);
              if (this.aborted || dGen !== this.downloadGen) return;
              continue;
            }
          }
          if (!this.aborted && dGen === this.downloadGen) {
            this.downloadReachedEof = true;
            this.downloadEofOffset = state.position;
            if (state.position > 0) this.confirmedLength = state.position;
            const ver = this.expectedCacheVersion();
            this.cache.markEof(this.cacheKey, state.position, ver);
            this.emitProgress(true);
            this.wakeData();
            this.scheduleGapFill(dGen);
          }
          return;
        } catch (error) {
          if (this.aborted || dGen !== this.downloadGen) return;
          const currentVer = this.cache.getVersion(this.cacheKey);
          if (this.cacheVersion > 0 && currentVer > 0 && currentVer !== this.cacheVersion) {
            this.restartForVersionChange(currentVer, this.reseekPositionForVersionChange());
            return;
          }
          if (error instanceof AudioHttpError && error.status === 416 && state.position > 0) {
            const rangeMatch = /^bytes\s+\*\/(\d+)$/i.exec((error.contentRange ?? '').trim());
            const parsedTotal = rangeMatch ? Number(rangeMatch[1]) : undefined;
            const reportedTotal =
              parsedTotal !== undefined && Number.isSafeInteger(parsedTotal)
                ? parsedTotal
                : undefined;
            if (reportedTotal !== undefined) {
              const prevVer = this.cacheVersion;
              const metaRes = this.cache.updateMeta(
                this.cacheKey,
                { contentLength: reportedTotal },
                this.expectedCacheVersion(),
              );
              if (
                metaRes.stale ||
                (prevVer > 0 && metaRes.changed && metaRes.version !== prevVer)
              ) {
                this.restartForVersionChange(
                  metaRes.version,
                  this.reseekPositionForVersionChange(),
                );
                return;
              }
              this.confirmedLength = reportedTotal;
            }
            const eofAt = reportedTotal ?? this.confirmedLength;
            const confirmedEof = eofAt !== undefined && state.position >= eofAt;
            if (confirmedEof) {
              const finalLength = eofAt;
              this.downloadReachedEof = true;
              this.downloadEofOffset = finalLength;
              if (finalLength > 0) {
                this.confirmedLength = finalLength;
                const ver = this.expectedCacheVersion();
                this.cache.markEof(this.cacheKey, finalLength, ver);
              }
              this.emitProgress(true);
              this.wakeData();
              return;
            }
          }
          if (state.position > before) resumes = 0;
          const resumable =
            error === state.transportError &&
            state.position > startOffset &&
            isRetryableStreamError(error) &&
            resumes < MAX_RESUMES;
          if (!resumable) throw error;
          await this.delay(RESUME_DELAY * 2 ** resumes++);
          if (this.aborted || dGen !== this.downloadGen) return;
          // Reconnect only once audio or cache growth is needed (a long pause stays offline).
          await this.waitDownloadBackpressure(dGen, dlHandle);
          if (this.aborted || dGen !== this.downloadGen) return;
        }
      }
    } catch (error) {
      if (this.aborted || dGen !== this.downloadGen) return;
      if (!background) this.downloadError = error;
      this.wakeData();
    } finally {
      if (this.downloadHandle === dlHandle) {
        this.unregisterDownloadHandle();
      } else {
        this.cache.unregisterDownload(dlHandle);
      }
      if (dGen === this.downloadGen) {
        this.downloadActive = false;
        this.wakeData();
      }
    }
  }

  /**
   * Once a filling download reaches the end, fetch the earliest gap left behind (e.g. by a
   * forward seek) so the whole file ends up cached. Cached runs along the way are skipped.
   * Without Range support a gap could only be refetched from byte 0, so it is left alone.
   */
  private scheduleGapFill(dGen: number): void {
    queueMicrotask(() => {
      if (this.aborted || this.failed || dGen !== this.downloadGen || this.downloadActive) return;
      if (this.acceptRanges !== true || !this.shouldFill()) return;
      const gap = this.contiguousAvailableEnd(0);
      if (gap >= this.downloadEofOffset) return;
      this.downloadReachedEof = false;
      void this.runDownload(++this.downloadGen, gap, true);
    });
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /**
   * Look up the canonical aligned chunk containing `state.position` in the persistent L2
   * Cache API store. Only runs after the server's current ETag & total length have been
   * confirmed in this session, so stale/updated audio files can never be spliced in.
   */
  private async tryReadDiskChunk(
    dGen: number,
    state: DownloadState,
    dlHandle: ActiveDownloadHandle,
  ): Promise<boolean> {
    const total = this.confirmedLength;
    if (
      !this.diskCache ||
      !this.networkValidated ||
      !this.etag ||
      total === undefined ||
      total <= 0 ||
      this.acceptRanges === false
    ) {
      return false;
    }
    const canon = canonicalChunkFor(state.position, total);
    if (!canon) return false;
    const [cStart, cEnd] = canon;
    const bytes = await this.diskCache.get(this.etag, total, cStart, cEnd);
    if (!bytes || this.aborted || dGen !== this.downloadGen) return false;
    if (!this.storeChunk(cStart, bytes, dGen)) return true;
    const nextPos = Math.max(cEnd, this.contiguousAvailableEnd(cStart));
    state.position = nextPos;
    this.downloadPosition = nextPos;
    dlHandle.position = nextPos;
    this.wakeData();
    this.emitProgress();
    return true;
  }

  /**
   * Once active playback crosses {@link DISK_PERSIST_AFTER_SECONDS}, unlock L2 disk persistence
   * and flush any canonical chunks already sitting in RAM SongCache.
   */
  private maybeCommitDiskPersist(): void {
    if (this.diskPersistCommitted || this.mode !== 'active' || prefersReducedData()) return;
    if ((this.callbacks.getPlaybackTime?.() ?? 0) < DISK_PERSIST_AFTER_SECONDS) return;
    this.diskPersistCommitted = true;
    this.persistAllCachedCanonicalChunks();
  }

  /**
   * Persist any canonical 2–4 MiB chunks overlapped by `[fromOffset, toOffset)` that are now
   * contiguously complete in RAM SongCache (subject to the L2 admission gates).
   */
  private persistCanonicalChunks(fromOffset: number, toOffset: number): void {
    this.maybeCommitDiskPersist();
    const total = this.confirmedLength;
    if (
      !this.diskCache ||
      !this.diskPersistCommitted ||
      this.mode !== 'active' ||
      prefersReducedData() ||
      !this.etag ||
      total === undefined ||
      !this.diskCache.isEligibleSize(total) ||
      toOffset <= fromOffset
    ) {
      return;
    }
    const ver = this.expectedCacheVersion();
    const etag = this.etag;
    let cursor = fromOffset;
    while (cursor < toOffset) {
      const canon = canonicalChunkFor(cursor, total);
      if (!canon) break;
      const [cStart, cEnd] = canon;
      if (
        !this.diskCache.hasKnown(etag, total, cStart, cEnd) &&
        this.cache.contiguousEnd(this.cacheKey, cStart, ver) >= cEnd
      ) {
        void this.diskCache.putLazy(etag, total, cStart, cEnd, () =>
          this.cache.readExactRange(this.cacheKey, cStart, cEnd, ver),
        );
      }
      cursor = cEnd;
    }
  }

  /** Backfill all currently cached RAM ranges into L2 disk cache once admission unlocks. */
  private persistAllCachedCanonicalChunks(): void {
    const total = this.confirmedLength;
    if (
      !this.diskCache ||
      !this.diskPersistCommitted ||
      this.mode !== 'active' ||
      prefersReducedData() ||
      !this.etag ||
      total === undefined ||
      !this.diskCache.isEligibleSize(total)
    ) {
      return;
    }
    for (const [start, end] of this.cache.getRanges(this.cacheKey, this.expectedCacheVersion())) {
      this.persistCanonicalChunks(start, end);
    }
  }

  /**
   * Read one HTTP response, starting at `state.position`, into the byte cache.
   * Throws on failure; `state.transportError` marks network-side failures.
   */
  private async readConnection(
    dGen: number,
    state: DownloadState,
    dlHandle: ActiveDownloadHandle,
  ): Promise<void> {
    const controller = new AbortController();
    this.downloadController = controller;
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let completed = false;
    const transport = <T>(promise: Promise<T>): Promise<T> =>
      promise.catch((error: unknown) => {
        state.transportError = error;
        throw error;
      });

    try {
      const headers: Record<string, string> = {};
      const readStartOffset = state.position;
      const resuming = state.position > state.startOffset;
      const useResolved = state.position > 0;
      const targetUrl = useResolved ? (this.resolvedUrl ?? this.url) : this.url;
      let ranged = this.acceptRanges !== false && !/^(?:blob|data):/i.test(targetUrl);
      if (ranged) {
        const rangeEnd = this.nextRangeEnd(state.position);
        headers.Range = `bytes=${state.position}-${rangeEnd - 1}`;
      }

      // Only initial track startup uses the tight 4s timeout so broken/CORS URLs fail over fast;
      // mid-track Range seeks and reconnects on an already-working stream use the full 12s budget.
      const headerTimeout =
        this.foreground && !this.hasProducedAudio && !resuming ? STARTUP_STALL_MS : STREAM_STALL_MS;
      try {
        response = await transport(
          this.fetchWithFallback({ headers }, controller, headerTimeout, useResolved),
        );
      } catch (error) {
        // Probing an unknown server: an engine that preflights cross-origin Range (or a server
        // rejecting Range with 400/501) fails the initial request. Retry once without Range.
        const rangeRejected =
          error instanceof TypeError ||
          (state.position === 0 &&
            error instanceof AudioHttpError &&
            (error.status === 400 || error.status === 501));
        if (
          !ranged ||
          this.acceptRanges !== undefined ||
          !rangeRejected ||
          this.aborted ||
          dGen !== this.downloadGen
        ) {
          throw error;
        }
        ranged = false;
        delete headers.Range;
        state.transportError = undefined;
        response = await transport(
          this.fetchWithFallback({ headers }, controller, headerTimeout, useResolved),
        );
        // Only disable Range when the same endpoint answered directly; if a redirector rejected
        // preflight before forwarding to a Range-capable CDN, let the resolved CDN decide.
        if (!response.redirected && (!response.url || response.url === targetUrl)) {
          this.acceptRanges = false;
        }
      }
      if (this.aborted || dGen !== this.downloadGen) {
        void response.body?.cancel().catch(() => {});
        return;
      }

      const contentEncoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
      const compressed = contentEncoding.length > 0 && contentEncoding !== 'identity';
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !this.contentType) this.contentType = contentType;
      const acceptRangesHeader = (response.headers.get('accept-ranges') ?? '').toLowerCase();
      if (compressed) {
        this.acceptRanges = false;
      } else if (response.status === 206 || acceptRangesHeader.includes('bytes')) {
        this.acceptRanges = true;
      } else if (ranged || acceptRangesHeader === 'none') {
        // A full 200 to a Range request: the server ignores ranges.
        this.acceptRanges = false;
      }

      let bodyStart = 0;
      let rangeExpectedEnd: number | undefined;
      let confirmedResponseLength: number | undefined;
      let wireResponseLength: number | undefined;
      if (!compressed) {
        if (response.status === 206) {
          const contentRangeHeader = response.headers.get('content-range');
          if (contentRangeHeader !== null && contentRangeHeader.trim() !== '') {
            const range = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRangeHeader.trim());
            if (!range) {
              throw new UnsupportedStreamError(
                `Invalid Content-Range header on 206: ${contentRangeHeader}`,
              );
            }
            bodyStart = Number(range[1]);
            const rangeEnd = Number(range[2]);
            if (rangeEnd < bodyStart) {
              throw new UnsupportedStreamError(
                `Invalid Content-Range bounds on 206: ${contentRangeHeader}`,
              );
            }
            rangeExpectedEnd = rangeEnd + 1;
            if (range[3] !== '*') {
              const total = Number(range[3]);
              if (!Number.isFinite(total) || rangeEnd >= total) {
                throw new UnsupportedStreamError(
                  `Invalid Content-Range total on 206: ${contentRangeHeader}`,
                );
              }
              confirmedResponseLength = total;
            }
          } else {
            bodyStart = ranged ? state.position : 0;
          }
        } else {
          // Inspect Content-Length on every uncompressed 200 (including Range fallbacks)
          // so a changed resource length triggers a clean version bump before skipping prefix.
          const cl = Number(response.headers.get('content-length'));
          if (Number.isFinite(cl) && cl > 0) {
            if (contentEncoding === 'identity') {
              confirmedResponseLength = cl;
            } else {
              wireResponseLength = cl;
            }
          }
        }
      }

      const etag = response.headers.get('etag') ?? undefined;
      const prevVersion = this.cacheVersion;
      const metaRes = this.cache.updateMeta(
        this.cacheKey,
        {
          contentLength: confirmedResponseLength,
          wireContentLength: wireResponseLength,
          contentType: this.contentType,
          acceptRanges: this.acceptRanges,
          resolvedUrl: this.resolvedUrl,
          etag,
        },
        this.expectedCacheVersion(),
      );
      if (metaRes.stale) {
        // Another stream already bumped the cache version; never write this stale response.
        void response.body?.cancel().catch(() => {});
        this.restartForVersionChange(metaRes.version, this.reseekPositionForVersionChange());
        return;
      }
      if (prevVersion === 0) {
        this.cacheVersion = metaRes.version;
        dlHandle.version = metaRes.version;
      } else if (metaRes.changed && metaRes.version !== prevVersion) {
        // This response itself revealed a new server version (ETag or Content-Length changed).
        if (
          state.position === 0 &&
          bodyStart === 0 &&
          !this.emittedToCallback &&
          !this.hasProducedAudio
        ) {
          this.cacheVersion = metaRes.version;
          dlHandle.version = metaRes.version;
          // Reinitialize local length/compression/codec state from the new version before decoding.
          const nextMeta = this.cache.getMeta(this.cacheKey, metaRes.version);
          this.confirmedLength = nextMeta?.contentLength;
          this.transparentCompression = Boolean(nextMeta?.transparentCompression);
          this.wireContentLength = this.transparentCompression
            ? undefined
            : nextMeta?.wireContentLength;
          this.decoderDelay = 0;
          this.decoderConfigVerified = false;
          // Drop any sniffed prefix or demuxer state from the obsolete version before decoding.
          if (this.decodeOffset > 0 || this.demuxer !== null) {
            const nextGen = ++this.streamGen;
            this.abortDecodeController();
            this.closeDecoder();
            this.demuxer = null;
            this.container = undefined;
            this.format = null;
            this.syncedDemuxerFormat = null;
            this.exactDurationConfirmed = false;
            this.resampler = null;
            this.pcmSampleRate = 0;
            this.pcmTrimEnd = 0;
            this.prebuffer = [];
            this.prebufferedFrames = 0;
            this.prebufferRaw = false;
            this.pendingResamplerFlush = false;
            this.trimStartRemaining = 0;
            this.trimEndWindow = [];
            this.trimEndWindowFrames = 0;
            this.overflowPart = undefined;
            this.decodeOffset = 0;
            this.decodedSourceFrames = 0;
            this.contiguousDecodedFrames = 0;
            this.decodingFromStart = true;
            this.emittedOutputFrames = 0;
            if (this.cachePin) this.cachePin.readPos = 0;
            this.wakeAll();
            void this.runDecode(nextGen, null);
          }
        } else {
          void response.body?.cancel().catch(() => {});
          this.restartForVersionChange(metaRes.version, this.reseekPositionForVersionChange());
          return;
        }
      }
      if (compressed) {
        this.confirmedLength = undefined;
        this.wireContentLength = undefined;
        this.transparentCompression = true;
      } else {
        if (confirmedResponseLength !== undefined) {
          this.confirmedLength = confirmedResponseLength;
        }
        if (wireResponseLength !== undefined && !this.transparentCompression) {
          this.wireContentLength = wireResponseLength;
        }
      }
      this.networkValidated = true;
      this.etag = etag ?? this.cache.getMeta(this.cacheKey, this.expectedCacheVersion())?.etag;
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
        if (skip > 0) this.cacheRepeatedBytes(bodyStart, all.subarray(0, skip));
        const slice = skip > 0 ? all.subarray(skip) : all;
        const chunkOffset = state.position;
        state.position += slice.byteLength;
        this.downloadPosition = state.position;
        dlHandle.position = state.position;
        if (rangeExpectedEnd !== undefined && state.position > rangeExpectedEnd) {
          throw new UnsupportedStreamError(
            'Server returned more bytes than declared in Content-Range',
          );
        }
        if (
          (this.confirmedLength !== undefined && state.position > this.confirmedLength) ||
          (wireResponseLength !== undefined &&
            response.status !== 206 &&
            state.position !== wireResponseLength)
        ) {
          // Transparently decompressed response differed from declared Content-Length.
          this.confirmedLength = undefined;
          this.wireContentLength = undefined;
          this.transparentCompression = true;
          this.acceptRanges = false;
          this.cache.updateMeta(
            this.cacheKey,
            { transparentCompression: true, acceptRanges: false },
            this.expectedCacheVersion(),
          );
        }
        if (slice.byteLength > 0) {
          if (!this.storeChunk(chunkOffset, slice, dGen)) return;
          this.wakeData();
        }
        this.persistCanonicalChunks(readStartOffset, state.position);
        if (
          response.status === 206 &&
          rangeExpectedEnd !== undefined &&
          !this.reachesKnownEnd(state.position)
        ) {
          state.chunkCompleted = true;
        }
        completed = true;
        return;
      }

      reader = response.body.getReader();
      // A server-honored bounded 206 chunk (<= 2 * RANGE_CHUNK_BYTES) drains straight into the
      // cache so the HTTP/2 stream closes cleanly (no mid-chunk hang/abort and cacheable 206);
      // backpressure pauses between chunks in runDownload instead. Unbounded 200/206 streams
      // still pause mid-stream.
      const isBoundedChunk =
        response.status === 206 &&
        rangeExpectedEnd !== undefined &&
        rangeExpectedEnd - bodyStart <= RANGE_CHUNK_BYTES * 2;
      while (!this.aborted && dGen === this.downloadGen) {
        if (!isBoundedChunk || this.overflowPart) {
          await this.waitDownloadBackpressure(dGen, dlHandle);
          if (this.aborted || dGen !== this.downloadGen) break;
        }

        const stallMs = this.hasProducedAudio ? STREAM_STALL_MS : STARTUP_STALL_MS;
        const { done, value } = await transport(this.readChunkWithStallTimeout(reader, stallMs));
        if (this.aborted || dGen !== this.downloadGen) break;
        if (done) {
          if (response.status === 206 && rangeExpectedEnd !== undefined) {
            if (state.position < rangeExpectedEnd) {
              // The connection closed before delivering the full requested 206 byte range.
              state.transportError = new StreamStallError('Audio stream ended early');
              throw state.transportError;
            }
            if (!this.reachesKnownEnd(state.position)) {
              state.chunkCompleted = true;
            }
          } else if (this.confirmedLength !== undefined && state.position < this.confirmedLength) {
            // The connection closed early before reaching a confirmed uncompressed byte length.
            state.transportError = new StreamStallError('Audio stream ended early');
            throw state.transportError;
          }
          if (
            wireResponseLength !== undefined &&
            response.status !== 206 &&
            state.position !== wireResponseLength
          ) {
            // Uncompressed body length differed from wire Content-Length (e.g. CORS-hidden gzip
            // that expanded or shrank the payload): record transparent compression cleanly.
            this.wireContentLength = undefined;
            this.transparentCompression = true;
            this.acceptRanges = false;
            this.cache.updateMeta(
              this.cacheKey,
              { transparentCompression: true, acceptRanges: false },
              this.expectedCacheVersion(),
            );
          }
          this.persistCanonicalChunks(readStartOffset, state.position);
          completed = true;
          return;
        }

        if (!value || value.byteLength === 0) continue;
        let chunk = value;
        if (skip > 0) {
          const repeated = chunk.byteLength <= skip ? chunk : chunk.subarray(0, skip);
          this.cacheRepeatedBytes(state.position - skip, repeated);
          if (chunk.byteLength <= skip) {
            skip -= chunk.byteLength;
            continue;
          }
          chunk = chunk.subarray(skip);
          skip = 0;
        }
        const chunkOffset = state.position;
        state.position += chunk.byteLength;
        this.downloadPosition = state.position;
        dlHandle.position = state.position;
        if (rangeExpectedEnd !== undefined && state.position > rangeExpectedEnd) {
          throw new UnsupportedStreamError(
            'Server returned more bytes than declared in Content-Range',
          );
        }
        if (
          (this.confirmedLength !== undefined && state.position > this.confirmedLength) ||
          (this.wireContentLength !== undefined && state.position > this.wireContentLength)
        ) {
          // Decompressed stream exceeded wire Content-Length (e.g. CORS-hidden gzip).
          this.confirmedLength = undefined;
          this.wireContentLength = undefined;
          this.transparentCompression = true;
          this.acceptRanges = false;
          this.cache.updateMeta(
            this.cacheKey,
            { transparentCompression: true, acceptRanges: false },
            this.expectedCacheVersion(),
          );
        }
        if (!this.storeChunk(chunkOffset, chunk, dGen)) return;
        this.wakeData();
        if (this.overflowPart) this.emitProgress();
        if (this.acceptRanges === true && !this.overflowPart) {
          // An earlier pass or a peer stream already cached what follows: close this connection
          // and continue after it instead of downloading the same bytes again.
          const ver = this.expectedCacheVersion();
          const cachedEnd = this.cache.contiguousEnd(this.cacheKey, state.position, ver);
          if (
            cachedEnd > state.position &&
            (cachedEnd - state.position >= RANGE_SEEK_REUSE_BYTES ||
              this.reachesKnownEnd(cachedEnd))
          ) {
            this.persistCanonicalChunks(readStartOffset, state.position);
            state.position = cachedEnd;
            this.downloadPosition = cachedEnd;
            dlHandle.position = cachedEnd;
            state.skippedCached = true;
            return;
          }
        }
      }
    } finally {
      if (!completed && !controller.signal.aborted) {
        controller.abort();
      }
      if (reader) {
        void reader.cancel().catch(() => {});
      } else if (!completed && response?.body) {
        void response.body.cancel().catch(() => {});
      }
      if (this.downloadController === controller) this.downloadController = undefined;
    }
  }

  private async runDecode(gen: number, seekTarget: SeekTarget | null): Promise<void> {
    const controller = new AbortController();
    this.decodeController = controller;
    this.tailTransportError = undefined;
    try {
      const startOffset = seekTarget?.byteOffset ?? 0;
      const decodeFromOrigin =
        seekTarget === null ||
        (seekTarget.targetSample === 0 &&
          this.format !== null &&
          seekTarget.byteOffset === this.format.dataOffset);
      const confirmedLength = this.knownLength();
      const eofBound =
        confirmedLength ??
        this.cache.getMeta(this.cacheKey, this.expectedCacheVersion())?.eofOffset;
      const exactTotalFrames =
        this.container !== 'mp3' || this.exactDurationConfirmed
          ? this.format?.totalFrames
          : undefined;
      const targetAtEof = Boolean(
        seekTarget &&
          ((eofBound !== undefined && startOffset >= eofBound) ||
            (exactTotalFrames !== undefined &&
              exactTotalFrames > 0 &&
              seekTarget.targetSample >= exactTotalFrames)),
      );
      if (targetAtEof) {
        // Seeking to or past confirmed EOF: finish cleanly without triggering HTTP 416.
        await this.finishStream(gen, decodeFromOrigin);
        return;
      }
      if (seekTarget && this.format && this.format.codec !== 'pcm') {
        await this.configureDecoder(this.format, gen);
      }

      let readPos = startOffset;
      this.decodeOffset = readPos;
      if (this.cachePin) this.cachePin.readPos = readPos;
      let sniffBuf: Uint8Array = new Uint8Array(0);
      const calibFmt = this.format;
      let approxCalib: {
        targetSample: number;
        lowByte: number;
        lowSample: number;
        highByte: number;
        highSample: number;
        probeByte: number;
        attempts: number;
        ramOnly: boolean;
      } | null = null;
      if (seekTarget && this.container === 'flac' && calibFmt && this.demuxer) {
        if (seekTarget.approximate) {
          approxCalib = {
            targetSample: seekTarget.targetSample,
            lowByte: calibFmt.dataOffset,
            lowSample: 0,
            highByte:
              seekTarget.upperBound?.byteOffset ??
              eofBound ??
              this.estimatedLength() ??
              seekTarget.byteOffset,
            highSample:
              seekTarget.upperBound?.sample ??
              calibFmt.totalFrames ??
              Math.round((calibFmt.duration ?? 0) * calibFmt.sampleRate),
            probeByte: seekTarget.byteOffset,
            attempts: 0,
            ramOnly: false,
          };
        } else if (
          seekTarget.upperBound &&
          seekTarget.targetSample - seekTarget.streamSample > calibFmt.sampleRate * 1.5 &&
          seekTarget.upperBound.byteOffset > seekTarget.byteOffset + 32 * 1024 &&
          seekTarget.upperBound.sample > seekTarget.targetSample &&
          this.contiguousAvailableEnd(seekTarget.byteOffset) >= seekTarget.upperBound.byteOffset
        ) {
          // Sparse SEEKTABLE / checkpoint bracket is already 100% in RAM: binary-search inside
          // memory with zero network requests to avoid decoding & discarding many seconds of FLAC.
          const lowByte = seekTarget.byteOffset;
          const lowSample = seekTarget.streamSample;
          const highByte = seekTarget.upperBound.byteOffset;
          const highSample = seekTarget.upperBound.sample;
          const leadSamples = Math.round(0.25 * calibFmt.sampleRate);
          const aimSample = Math.max(lowSample, seekTarget.targetSample - leadSamples);
          const ratio = Math.max(
            0,
            Math.min(1, (aimSample - lowSample) / Math.max(1, highSample - lowSample)),
          );
          const est = lowByte + Math.floor((highByte - lowByte) * ratio);
          if (est > lowByte + 4096 && est < highByte && this.readCachedSlice(est) !== null) {
            this.demuxer.resetForSeek({
              byteOffset: est,
              targetSample: seekTarget.targetSample,
              streamSample: lowSample,
            });
            readPos = est;
            this.decodeOffset = est;
            if (this.cachePin) this.cachePin.readPos = est;
            approxCalib = {
              targetSample: seekTarget.targetSample,
              lowByte,
              lowSample,
              highByte,
              highSample,
              probeByte: est,
              attempts: 0,
              ramOnly: true,
            };
          }
        }
      }

      const repositionApproxProbe = (nextByte: number, lowSample: number) => {
        if (!this.demuxer || !approxCalib) return;
        approxCalib.attempts++;
        approxCalib.probeByte = nextByte;
        this.demuxer.resetForSeek({
          byteOffset: nextByte,
          targetSample: approxCalib.targetSample,
          streamSample: lowSample,
        });
        readPos = nextByte;
        this.decodeOffset = nextByte;
        if (this.cachePin) this.cachePin.readPos = nextByte;
        const cachedEndAtProbe = this.contiguousAvailableEnd(nextByte);
        if (!this.isOffsetCoveredByDownload(cachedEndAtProbe, this.rangeReuseDistance())) {
          if (this.downloadActive) this.stopDownload();
          this.overflowPart = undefined;
          this.downloadError = undefined;
          this.downloadReachedEof = false;
        }
      };

      while (!this.aborted && !this.failed && gen === this.streamGen) {
        await this.waitDecodeBackpressure(gen);
        if (this.aborted || this.failed || gen !== this.streamGen) return;

        const slice = this.readCachedSlice(readPos);
        if (slice === null) {
          const currentVer = this.cache.getVersion(this.cacheKey);
          if (this.cacheVersion > 0 && currentVer > 0 && currentVer !== this.cacheVersion) {
            this.restartForVersionChange(currentVer, this.reseekPositionForVersionChange());
            return;
          }
          if (this.downloadError !== undefined) throw this.downloadError;
          if (this.isAtEof(readPos)) {
            if (approxCalib && approxCalib.probeByte > approxCalib.lowByte) {
              approxCalib.highByte = approxCalib.probeByte;
              const nextByte =
                approxCalib.attempts >= 5 || approxCalib.highByte - approxCalib.lowByte <= 4096
                  ? approxCalib.lowByte
                  : Math.max(
                      approxCalib.lowByte,
                      Math.floor((approxCalib.lowByte + approxCalib.highByte) / 2),
                    );
              repositionApproxProbe(nextByte, approxCalib.lowSample);
              continue;
            }
            if (!this.demuxer && sniffBuf.byteLength > 0) {
              throw new UnsupportedStreamError('Truncated audio header');
            }
            await this.finishStream(gen, decodeFromOrigin, approxCalib?.targetSample);
            return;
          }
          if (!this.isOffsetCoveredByDownload(readPos, this.rangeReuseDistance())) {
            // Either no download is running, or an active download is already past an LRU-evicted gap
            // or too far behind a Range seek target to wait sequentially.
            if (this.downloadActive) this.stopDownload();
            // Clear any stale overflow chunk past the evicted gap so the restarted download
            // is not deadlocked by download backpressure waiting for the gap to be decoded.
            if (this.overflowPart && this.overflowPart.start > readPos) {
              this.overflowPart = undefined;
            }
            this.downloadReachedEof = false;
            void this.runDownload(++this.downloadGen, readPos);
          }
          await this.waitForData(gen, readPos);
          continue;
        }

        readPos += slice.byteLength;
        this.decodeOffset = readPos;
        if (this.cachePin) this.cachePin.readPos = readPos;
        if (
          this.overflowPart &&
          readPos >= this.overflowPart.start + this.overflowPart.bytes.byteLength
        ) {
          this.overflowPart = undefined;
        }
        this.wakeDownload();
        this.maybeResumeDownload(readPos);
        this.maybeCommitDiskPersist();

        if (approxCalib && this.demuxer && this.format) {
          const probePackets = this.demuxer.push(slice);
          if (probePackets.length === 0) continue;
          const firstSample = probePackets[0].sampleOffset;
          if (firstSample === undefined) {
            approxCalib = null;
            await this.decodePackets(probePackets, gen);
            continue;
          }
          const inRam =
            approxCalib.ramOnly ||
            (approxCalib.highByte > approxCalib.lowByte &&
              this.contiguousAvailableEnd(approxCalib.lowByte) >= approxCalib.highByte);
          const maxAttempts = inRam ? 10 : 5;
          const leadSeconds = inRam ? 0.25 : FLAC_SEEK_LEAD_SECONDS;
          if (
            firstSample > approxCalib.targetSample &&
            approxCalib.probeByte > approxCalib.lowByte
          ) {
            approxCalib.highByte = approxCalib.probeByte;
            approxCalib.highSample = firstSample;
            let nextByte: number;
            if (
              approxCalib.attempts >= maxAttempts ||
              approxCalib.highByte - approxCalib.lowByte <= 4096
            ) {
              nextByte = approxCalib.lowByte;
            } else {
              // Step back by the overshoot plus the lead at the average byte rate, so the
              // next probe lands just before the target instead of far back (another probe).
              const bytesPerSample =
                (approxCalib.highByte - approxCalib.lowByte) /
                Math.max(1, approxCalib.highSample - approxCalib.lowSample);
              const backSamples =
                firstSample - approxCalib.targetSample + this.format.sampleRate * leadSeconds;
              const est = Math.floor(approxCalib.highByte - backSamples * bytesPerSample);
              nextByte = Math.max(approxCalib.lowByte, Math.min(approxCalib.highByte - 4096, est));
            }
            repositionApproxProbe(nextByte, approxCalib.lowSample);
            continue;
          }
          const deficitSamples = approxCalib.targetSample - firstSample;
          const maxDeficitSamples = Math.round(this.format.sampleRate * (inRam ? 0.35 : 4));
          const minByteGap = inRam ? 16 * 1024 : 64 * 1024;
          if (
            deficitSamples > maxDeficitSamples &&
            approxCalib.attempts < maxAttempts &&
            approxCalib.highByte - approxCalib.probeByte > minByteGap &&
            approxCalib.highSample > approxCalib.targetSample
          ) {
            approxCalib.lowByte = approxCalib.probeByte;
            approxCalib.lowSample = firstSample;
            const sampleSpan = Math.max(1, approxCalib.highSample - approxCalib.lowSample);
            const ratio = Math.max(
              0,
              Math.min(1, (approxCalib.targetSample - approxCalib.lowSample) / sampleSpan),
            );
            const byteSpan = approxCalib.highByte - approxCalib.lowByte;
            const est = approxCalib.lowByte + Math.floor(byteSpan * ratio * (inRam ? 0.98 : 0.95));
            if (
              est > approxCalib.lowByte + 4096 &&
              est < approxCalib.highByte &&
              (!approxCalib.ramOnly || this.readCachedSlice(est) !== null)
            ) {
              repositionApproxProbe(est, approxCalib.lowSample);
              continue;
            }
          }
          const pcmScale =
            this.pcmSampleRate > 0 && this.format.sampleRate > 0
              ? this.pcmSampleRate / this.format.sampleRate
              : 1;
          this.trimStartRemaining =
            Math.round(Math.max(0, deficitSamples) * pcmScale) + this.decoderDelay;
          approxCalib = null;
          await this.decodePackets(probePackets, gen);
          continue;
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
          this.demuxer = createDemuxer(kind, this.demuxerLengthFor(kind));
          chunk = sniffBuf;
          sniffBuf = new Uint8Array(0);
        }
        await this.handleBytes(chunk, this.contentType, gen, controller);
      }
    } catch (error) {
      if (this.aborted || gen !== this.streamGen) return;
      const currentVer = this.cache.getVersion(this.cacheKey);
      if (this.cacheVersion > 0 && currentVer > 0 && currentVer !== this.cacheVersion) {
        this.restartForVersionChange(currentVer, this.reseekPositionForVersionChange());
        return;
      }
      this.failed = true;
      if (error !== this.downloadError && error !== this.tailTransportError) {
        // Container or decode data is invalid: purge this cached version so retries start clean.
        this.cache.invalidate(this.cacheKey, this.expectedCacheVersion());
      }
      this.stopDownload();
      this.closeDecoder();
      this.releaseCacheHandles();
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
      this.demuxer = createDemuxer(kind, this.demuxerLengthFor(kind));
    }

    let packets = this.demuxer.push(chunk);

    // Handle non-fast-start MP4 where `moov` sits after `mdat`.
    if (!this.format && this.demuxer.pendingMoovOffset !== undefined && this.demuxer.supplyMoov) {
      if (this.acceptRanges === false) {
        throw new UnsupportedStreamError('MP4 moov at end without Range support');
      }
      const moovOffset = this.demuxer.pendingMoovOffset;
      const moovController = controller ?? new AbortController();
      let moovResp: Response;
      try {
        moovResp = await this.fetchWithFallback(
          { headers: { Range: `bytes=${moovOffset}-` } },
          moovController,
          STARTUP_STALL_MS,
          true,
        );
      } catch (error) {
        this.tailTransportError = error;
        throw error;
      }
      if (this.aborted || gen !== this.streamGen) {
        void moovResp.body?.cancel().catch(() => {});
        return;
      }
      const moovEncoding = (moovResp.headers.get('content-encoding') ?? '').trim().toLowerCase();
      const moovCompressed = moovEncoding.length > 0 && moovEncoding !== 'identity';
      let moovTotalLength: number | undefined;
      let moovWireLength: number | undefined;
      if (!moovCompressed) {
        if (moovResp.status === 206) {
          const range = /bytes\s+(\d+)-\d+\/(\d+|\*)/i.exec(
            moovResp.headers.get('content-range') ?? '',
          );
          if (range && range[2] !== '*') moovTotalLength = Number(range[2]);
        } else {
          const cl = Number(moovResp.headers.get('content-length'));
          if (Number.isFinite(cl) && cl > 0) {
            if (moovEncoding === 'identity') moovTotalLength = cl;
            else moovWireLength = cl;
          }
        }
      }
      const moovEtag = moovResp.headers.get('etag') ?? undefined;
      const moovPrevVer = this.cacheVersion;
      const moovMeta = this.cache.updateMeta(
        this.cacheKey,
        {
          contentLength: moovTotalLength,
          wireContentLength: moovWireLength,
          ...(moovResp.status === 206 ? { acceptRanges: true } : {}),
          resolvedUrl: this.resolvedUrl,
          etag: moovEtag,
        },
        this.expectedCacheVersion(),
      );
      if (
        moovMeta.stale ||
        (moovPrevVer > 0 && moovMeta.changed && moovMeta.version !== moovPrevVer)
      ) {
        void moovResp.body?.cancel().catch(() => {});
        this.restartForVersionChange(moovMeta.version);
        return;
      }
      if (moovResp.status !== 206) {
        void moovResp.body?.cancel().catch(() => {});
        this.acceptRanges = false;
        throw new UnsupportedStreamError('MP4 moov at end without Range support');
      }
      if (moovPrevVer === 0) this.cacheVersion = moovMeta.version;
      if (moovTotalLength !== undefined) this.confirmedLength = moovTotalLength;
      this.acceptRanges = true;
      let moovBytes: Uint8Array;
      try {
        moovBytes = await this.readResponseBytesWithStallTimeout(
          moovResp,
          moovController,
          STARTUP_STALL_MS,
        );
      } catch (error) {
        this.tailTransportError = error;
        throw error;
      }
      if (this.aborted || gen !== this.streamGen) return;
      if (this.cacheVersion > 0 && this.cache.getVersion(this.cacheKey) !== this.cacheVersion) {
        this.restartForVersionChange(this.cache.getVersion(this.cacheKey));
        return;
      }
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
      const delay = await mp3DecoderDelay();
      if (this.aborted || gen !== this.streamGen) return;
      this.decoderDelay = delay;
      fmt = {
        ...fmt,
        trimStart: fmt.trimStart + this.decoderDelay,
        trimEnd: Math.max(0, fmt.trimEnd - this.decoderDelay),
      };
    }
    this.format = fmt;
    this.pcmSampleRate = fmt.sampleRate;
    this.pcmTrimEnd = fmt.trimEnd;
    this.trimStartRemaining = fmt.trimStart;
    this.resampler = new StreamingResampler(
      fmt.sampleRate,
      this.targetSampleRate,
      Math.min(2, fmt.channels),
    );
    if (fmt.codec !== 'pcm') {
      await this.configureDecoder(fmt, gen);
    }
    if (this.aborted || gen !== this.streamGen) return;
    this.syncedDemuxerFormat = demuxerFormat;
    if (this.pendingVersionReseek !== undefined && !this.aborted && gen === this.streamGen) {
      const target = this.pendingVersionReseek;
      this.pendingVersionReseek = undefined;
      const landed = this.seek(target);
      if (this.mode === 'active') {
        this.callbacks.onReset?.(landed ? landed.time : 0);
      }
    }
    if (!this.aborted) {
      this.callbacks.onFormat(fmt);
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
    if (fmt.webCodecsCodec === 'flac' && fmt.description) {
      // WebKit reports FLAC as supported but fails every decode with the standard description
      // until it is passed in AudioToolbox's 'dfLa' form; a one-time probe settles which works.
      const form = await flacDescriptionForm();
      if (this.aborted || gen !== this.streamGen) return;
      const description =
        form === 'dfla' ? flacDescriptionToDfla(fmt.description) : form && fmt.description;
      if (!description) throw new UnsupportedStreamError('WebCodecs FLAC decoding unavailable');
      config.description = description;
      this.decoderConfigVerified = true;
    }
    if (!this.decoderConfigVerified) {
      const support = await AudioDecoder.isConfigSupported(config);
      if (this.aborted || gen !== this.streamGen) return;
      if (!support.supported) {
        throw new UnsupportedStreamError(`Unsupported WebCodecs codec: ${fmt.webCodecsCodec}`);
      }
      this.decoderConfigVerified = true;
    }

    // Reuse an existing live AudioDecoder across seeks via reset() + configure() to avoid
    // codec thread teardown/recreation overhead, falling back to a fresh instance on any error.
    if (this.decoder && this.decoder.state !== 'closed') {
      this.decoderReconfiguring = true;
      try {
        this.decoderError = undefined;
        this.decoderGen = gen;
        if (this.decoder.state === 'configured') this.decoder.reset();
        this.decoder.configure(config);
        if (!this.decoderError) return;
      } catch {
        /* Fall back to creating a fresh AudioDecoder below. */
      } finally {
        this.decoderReconfiguring = false;
      }
    }

    this.closeDecoder();
    this.decoderGen = gen;
    this.decoderError = undefined;
    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          if (this.aborted || this.decoderGen !== this.streamGen) return;
          const activeGen = this.decoderGen;
          const actualRate = audioData.sampleRate;
          if (actualRate > 0 && this.format && actualRate !== this.pcmSampleRate) {
            const baseRate = this.pcmSampleRate || this.format.sampleRate;
            const scale = baseRate > 0 ? actualRate / baseRate : 1;
            // Release only the portion of the held trim window genuinely displaced past pcmTrimEnd
            // by the incoming packet's post-trimStart frames, and resample any remaining held frames
            // onto the new sample-rate grid so valid audio is never dropped across a rate change.
            const effectiveIncoming = Math.max(
              0,
              audioData.numberOfFrames - Math.round(this.trimStartRemaining * scale),
            );
            if (this.trimEndWindow.length > 0 && effectiveIncoming > 0) {
              const incomingAtOldRate = Math.floor(effectiveIncoming / scale);
              let toRelease = Math.min(
                this.trimEndWindowFrames,
                Math.max(0, this.trimEndWindowFrames + incomingAtOldRate - this.pcmTrimEnd),
              );
              while (toRelease > 0 && this.trimEndWindow.length > 0) {
                if (this.aborted || activeGen !== this.streamGen) return;
                const head = this.trimEndWindow[0];
                const headLen = head[0]?.length ?? 0;
                if (headLen <= toRelease) {
                  this.trimEndWindow.shift();
                  this.trimEndWindowFrames -= headLen;
                  toRelease -= headLen;
                  if (headLen > 0) this.emitValidPcm(head, headLen);
                } else {
                  const emitPart = sliceChannels(head, 0, toRelease);
                  this.trimEndWindow[0] = sliceChannels(head, toRelease, headLen);
                  this.trimEndWindowFrames -= toRelease;
                  this.emitValidPcm(emitPart, toRelease);
                  toRelease = 0;
                }
              }
              if (this.aborted || activeGen !== this.streamGen) return;
            }
            const preservedWindow: Float32Array[][] = [];
            let preservedFrames = 0;
            if (this.trimEndWindow.length > 0) {
              const chCount = this.trimEndWindow[0].length;
              const conv = new StreamingResampler(baseRate, actualRate, chCount);
              for (const held of this.trimEndWindow) {
                const resampled = conv.process(held);
                const len = resampled[0]?.length ?? 0;
                if (len > 0) {
                  preservedWindow.push(resampled);
                  preservedFrames += len;
                }
              }
              const tail = conv.flush();
              const tailLen = tail?.[0]?.length ?? 0;
              if (tail && tailLen > 0) {
                preservedWindow.push(tail);
                preservedFrames += tailLen;
              }
            }
            if (this.prebuffer.length > 0) {
              this.canDeferPreloadResample = false;
            }
            if (this.mode === 'preload' && this.resampler) {
              if (this.prebufferRaw && this.prebuffer.length > 0) {
                // Convert already-buffered chunks at the previous sample rate before rebuilding the resampler.
                const converted: Float32Array[][] = [];
                let convertedFrames = 0;
                for (const rawChunk of this.prebuffer) {
                  const resampled = this.resampler.process(rawChunk);
                  const len = resampled[0]?.length ?? 0;
                  if (len > 0) {
                    converted.push(resampled);
                    convertedFrames += len;
                  }
                }
                this.prebuffer = converted;
                this.prebufferedFrames = convertedFrames;
                this.emittedOutputFrames += convertedFrames;
                this.prebufferRaw = false;
              }
              const flushed = this.resampler.flush();
              if (flushed && (flushed[0]?.length ?? 0) > 0) {
                const outFrames = flushed[0].length;
                this.prebuffer.push(flushed);
                this.prebufferedFrames += outFrames;
                this.emittedOutputFrames += outFrames;
                if (!this.hasProducedAudio) {
                  this.hasProducedAudio = true;
                  this.readyResolve();
                }
              }
            } else if (this.mode === 'active' && this.resampler) {
              const flushed = this.resampler.flush();
              if (flushed && (flushed[0]?.length ?? 0) > 0) {
                const outFrames = flushed[0].length;
                this.emittedOutputFrames += outFrames;
                if (!this.hasProducedAudio) {
                  this.hasProducedAudio = true;
                  this.readyResolve();
                }
                this.emittedToCallback = true;
                this.callbacks.onPcm(flushed, outFrames);
              }
            }
            if (this.aborted || activeGen !== this.streamGen) return;
            this.pcmSampleRate = actualRate;
            this.trimStartRemaining = Math.round(this.trimStartRemaining * scale);
            this.pcmTrimEnd =
              this.format.sampleRate > 0
                ? Math.round((this.format.trimEnd * actualRate) / this.format.sampleRate)
                : Math.round(this.pcmTrimEnd * scale);
            this.decodedSourceFrames = Math.round(this.decodedSourceFrames * scale);
            this.contiguousDecodedFrames = Math.round(this.contiguousDecodedFrames * scale);
            this.trimEndWindow = preservedWindow;
            this.trimEndWindowFrames = preservedFrames;
            this.resampler = new StreamingResampler(
              actualRate,
              this.targetSampleRate,
              Math.min(2, audioData.numberOfChannels || this.format.channels),
            );
          }
          const pcm = downmixToStereo(extractAudioData(audioData));
          this.handleDecodedPcm(pcm, activeGen);
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        this.decoderError = err;
        if (this.decoderReconfiguring) return;
        if (!this.aborted && !this.failed && this.decoderGen === this.streamGen) {
          this.failed = true;
          ++this.streamGen;
          this.cache.invalidate(this.cacheKey, this.expectedCacheVersion());
          this.stopDownload();
          this.closeDecoder();
          this.releaseCacheHandles();
          this.readyReject(err);
          this.callbacks.onError(err);
        }
      },
    });
    decoder.configure(config);
    if (this.decoderError) throw this.decoderError;
    this.decoder = decoder;
  }

  private waitDecoderQueue(decoder: AudioDecoder, gen: number): Promise<void> {
    const signal = this.decodeController?.signal;
    if (
      this.aborted ||
      gen !== this.streamGen ||
      signal?.aborted ||
      decoder.state !== 'configured' ||
      decoder.decodeQueueSize <= 32
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        clearTimeout(pollTimer);
        decoder.removeEventListener?.('dequeue', onDequeue);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onDequeue = () => {
        if (
          this.aborted ||
          gen !== this.streamGen ||
          decoder.state !== 'configured' ||
          decoder.decodeQueueSize <= 32
        ) {
          finish();
        }
      };
      const onAbort = () => finish();
      const stallTimer = setTimeout(() => {
        finish(new StreamStallError('AudioDecoder queue stalled'));
      }, DECODE_STALL_MS);
      const schedulePoll = () => {
        pollTimer = setTimeout(() => {
          if (
            this.aborted ||
            gen !== this.streamGen ||
            decoder.state !== 'configured' ||
            decoder.decodeQueueSize <= 32
          ) {
            finish();
            return;
          }
          schedulePoll();
        }, 25);
      };
      decoder.addEventListener?.('dequeue', onDequeue);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (decoder.decodeQueueSize <= 32) {
        finish();
        return;
      }
      schedulePoll();
    });
  }

  private flushDecoderWithTimeout(decoder: AudioDecoder, gen: number): Promise<void> {
    const signal = this.decodeController?.signal;
    if (
      this.aborted ||
      gen !== this.streamGen ||
      signal?.aborted ||
      decoder.state !== 'configured'
    ) {
      return Promise.resolve();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    return Promise.race([
      decoder.flush(),
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new StreamStallError('AudioDecoder flush stalled'));
        }, DECODE_STALL_MS);
        onAbort = () => resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    });
  }

  private async decodePackets(packets: DemuxedPacket[], gen: number): Promise<void> {
    const fmt = this.format;
    if (!fmt) return;

    if (fmt.codec === 'pcm') {
      for (const pkt of packets) {
        if (this.aborted || gen !== this.streamGen) return;
        const pcm = downmixToStereo(decodePcmPacket(pkt.data, fmt), fmt.pcm?.channelMask);
        this.handleDecodedPcm(pcm, gen);
      }
      return;
    }

    const decoder = this.decoder;
    if (decoder?.state !== 'configured') return;

    for (const pkt of packets) {
      if (this.aborted || gen !== this.streamGen) return;
      if (decoder.decodeQueueSize > 32) {
        await this.waitDecoderQueue(decoder, gen);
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
    const trimEnd = this.pcmTrimEnd;
    if (trimEnd > 0) {
      this.trimEndWindow.push(slice);
      this.trimEndWindowFrames += frames;
      while (this.trimEndWindowFrames > trimEnd && this.trimEndWindow.length > 0) {
        const excess = this.trimEndWindowFrames - trimEnd;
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
    if (this.decodingFromStart) this.contiguousDecodedFrames += sourceFrames;

    // Defer non-passthrough FIR resampling while preloading so a matching-rate successor
    // can adopt the predecessor's live resampler state on activate() for click-free seams.
    if (
      this.mode === 'preload' &&
      this.canDeferPreloadResample &&
      this.resampler &&
      !this.resampler.isPassthrough
    ) {
      this.prebufferRaw = true;
      this.prebuffer.push(channels);
      const srcRate = this.pcmSampleRate || fmt.sampleRate;
      this.prebufferedFrames += Math.max(
        1,
        Math.round((sourceFrames * this.targetSampleRate) / srcRate),
      );
      if (!this.hasProducedAudio) {
        this.hasProducedAudio = true;
        this.readyResolve();
      }
      if (!this.lastProgressComplete && this.downloadedSeconds() === 0) {
        this.emitProgress();
      }
      return;
    }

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
      this.emittedToCallback = true;
      this.callbacks.onPcm(outChannels, outFrames);
      if (
        this.downloadWakeResolver &&
        this.callbacks.getQueuedFrames() >= Math.ceil(LOW_WATER_SECONDS * this.targetSampleRate)
      ) {
        this.wakeDownload();
      }
    }

    if (!this.lastProgressComplete && this.downloadedSeconds() === 0) {
      this.emitProgress();
    }
  }

  private async finishStream(
    gen: number,
    decodeFromOrigin: boolean,
    approxTargetSample?: number,
  ): Promise<void> {
    if (this.aborted || this.failed || gen !== this.streamGen) return;
    if (this.demuxer) {
      const tailPackets = this.demuxer.flush();
      await this.initFormatIfNeeded(gen);
      if (this.aborted || this.failed || gen !== this.streamGen) return;
      this.syncDemuxerFormat();
      if (this.aborted || this.failed || gen !== this.streamGen) return;
      if (tailPackets.length > 0) {
        if (approxTargetSample !== undefined && tailPackets[0].sampleOffset !== undefined) {
          this.trimStartRemaining =
            Math.max(0, approxTargetSample - tailPackets[0].sampleOffset) + this.decoderDelay;
        }
        await this.decodePackets(tailPackets, gen);
      }
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;
    if (this.decoder && this.decoder.state === 'configured') {
      await this.flushDecoderWithTimeout(this.decoder, gen);
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;

    // Discard held `trimEnd` padding frames cleanly at EOF.
    this.trimEndWindow = [];
    this.trimEndWindowFrames = 0;

    if (!this.format) {
      throw new UnsupportedStreamError('Stream ended without valid audio format');
    }

    // Refine exact duration only after a continuous decode from the beginning of the track;
    // approximate seeks seed `decodedSourceFrames` from an estimate and must not overwrite duration.
    if (decodeFromOrigin) {
      const pcmRate = this.pcmSampleRate || this.format.sampleRate;
      const exactDuration = this.decodedSourceFrames / pcmRate;
      if (exactDuration > 0) {
        this.exactDurationConfirmed = true;
        if (exactDuration !== this.format.duration) {
          this.format = {
            ...this.format,
            totalFrames: Math.round(exactDuration * this.format.sampleRate),
            duration: exactDuration,
          };
          this.callbacks.onFormat(this.format);
        }
      }
    }
    if (this.aborted || this.failed || gen !== this.streamGen) return;

    if (
      this.mode === 'preload' &&
      this.canDeferPreloadResample &&
      this.resampler &&
      !this.resampler.isPassthrough
    ) {
      // Hold final FIR flush until activation so this short preloaded track can adopt
      // the predecessor's resampler state first.
      this.pendingResamplerFlush = true;
    } else {
      const handedOff = Boolean(
        this.mode === 'active' &&
          this.resampler &&
          !this.resampler.isPassthrough &&
          this.callbacks.takeResampler?.(this.resampler),
      );
      if (!handedOff) {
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
            this.emittedToCallback = true;
            this.callbacks.onPcm(resampledTail, outFrames);
          }
        }
      }
    }

    if (!this.hasProducedAudio) {
      this.hasProducedAudio = true;
      this.readyResolve();
    }

    this.finished = true;
    this.wakeDownload();
    this.closeDecoder();
    if (this.mode === 'active') {
      this.callbacks.onEnd();
    }
  }
}
