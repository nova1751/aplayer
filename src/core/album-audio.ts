import type { DiskCacheOptions, MediaClock } from '../types';
import { type ChunkDiskCache, resolveDiskCache } from './streaming/chunk-disk-cache';
import type { StreamingResampler } from './streaming/resampler';
import { SongCache } from './streaming/song-cache';
import {
  AudioHttpError,
  isRetryableStreamError,
  TrackStream,
  UnsupportedStreamError,
} from './streaming/track-stream';
import {
  CACHED_REBUFFER_SECONDS,
  CACHED_SEEK_BUFFER_SECONDS,
  REBUFFER_SECONDS,
  STREAM_WORKLET_CODE,
  STREAM_WORKLET_NAME,
} from './streaming/worklet-code';

type StreamTrack = {
  /** Monotonic worklet queue generation; set only while this track is registered in the worklet. */
  workletId?: number;
  url: string;
  stream?: TrackStream;
  duration: number;
  bufferedSeconds: number;
  baseTime: number;
  /** Audible position latched at pause() so pausing never jumps forward by output pipeline latency. */
  pausedDisplayTime?: number;
  playedFrames: number;
  statusCtxTime: number;
  queuedFrames: number;
  endedInWorklet: boolean;
  preloadAttempts: number;
  underrun: boolean;
  /** True while public `waiting` is active (MediaSession paused / loading indicator shown). */
  waitingPublic: boolean;
  /** True when the track must wait for the worklet to render frames before emitting `playing`. */
  awaitingAudio: boolean;
  /** True while pinning `currentTime` at `baseTime` until the worklet renders the first frame of this queue. */
  awaitingFirstFrame: boolean;
  /** True when the pending paused seek landed in local cache and qualifies for the waiting grace period. */
  cachedSeek: boolean;
  /** The stream failed for good after audio reached the worklet; finish natively once it drains. */
  streamFailed: boolean;
  /** Position requested before the stream knew its format; applied when playback starts. */
  pendingSeek?: number;
  /** Live FIR resampler handed off at EOF to a matching-rate successor for click-free seams. */
  handoffResampler?: StreamingResampler;
  /** Last rebuffer threshold posted to the worklet for this track (avoids redundant messages). */
  rebufferFrames?: number;
};

/** AudioContext.resume() did not complete; play this track through a media element instead. */
class ContextStalledError extends Error {}

type WorkletMessage =
  | {
      type: 'status';
      trackId: number;
      playedFrames: number;
      queuedFrames: number;
      nextTrackId: number;
      nextQueuedFrames: number;
      contextTime: number;
    }
  | {
      type: 'trackEnded';
      trackId: number;
      nextTrackId: number;
      playedFrames: number;
      contextTime: number;
    }
  | { type: 'underrun'; trackId: number; playedFrames: number; contextTime: number }
  | { type: 'resumed'; trackId: number; playedFrames: number; contextTime: number };

/** Longest wait for AudioContext.resume(), before any user gesture, to treat playback as blocked. */
const UNLOCK_TIMEOUT = 1000;
/**
 * Longest wait for AudioContext.resume() after a user gesture. A slow output device
 * opens well within this; WebKit's `interrupted` state can keep resume() pending forever.
 */
const RESUME_TIMEOUT = 3000;
const PRELOAD_SECONDS = 30;
const RETRY_DELAY = 500;
/** Grace window before a playing seek exposes public `waiting` (avoids MediaSession pause flicker). */
const SEEK_WAIT_GRACE_MS = 250;

/**
 * Build an 8-second 8 kHz mono 16-bit all-zero WAV blob URL.
 * Chromium only keeps a paused MediaSession card alive in Global Media Controls when backed
 * by an unmuted HTMLMediaElement >= 5 s; keeping this silent carrier completely outside the
 * Web Audio graph preserves full sound quality, sample rate, and latency.
 */
function createSilentCarrierUrl(): string {
  const sampleRate = 8000;
  const durationSec = 8;
  const dataBytes = sampleRate * 2 * durationSec;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeAscii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * APlayer's streaming gapless media clock for albums.
 *
 * Streams each track progressively (WAV / FLAC / MP3 / M4A) through an
 * AudioWorklet FIFO queue so playback starts as soon as the first audio frames
 * arrive instead of waiting for the entire file. Near track end, only the
 * successor's leading seconds are pre-buffered via backpressure and stitched
 * sample-for-sample behind the current track's final frame.
 */
export class AlbumAudio extends EventTarget implements MediaClock {
  private ctx?: AudioContext;
  private gain?: GainNode;
  private worklet?: AudioWorkletNode;
  private workletModuleReady?: Promise<void>;
  private workletReady?: Promise<AudioWorkletNode>;
  private workletUrl?: string;
  private current?: StreamTrack;
  private next?: StreamTrack;
  private native?: HTMLAudioElement;
  /** Persistent fallback element, pre-unlocked inside a user gesture for WebKit/iOS Safari. */
  private fallback?: HTMLAudioElement;
  private fallbackUnlocked = false;
  private fallbackMarkUrl?: string;
  private output?: HTMLAudioElement;
  private carrierUrl?: string;
  private playing = false;
  private playRevision = 0;
  private seekRevision = 0;
  private committedSeekRevision = 0;
  private inSeeking = false;
  private pendingSeeking?: { track: StreamTrack; time: number };
  private advancing = false;
  private advancingNextId?: number;
  private adoptingGapless = false;
  private nextTrackId = 1;
  private tick?: number;
  private preloadTimer?: number;
  private waitingGraceTimer?: number;
  private waitingDeferredTrackId?: number;
  private level = 1;
  /** The running context was suspended or interrupted under us while playing. */
  private contextStalled = false;
  private contextStallTimer?: number;
  private silent = false;
  /** URLs confirmed to require native playback (unsupported streaming format or CORS-blocked). */
  private readonly nativeOnlyUrls = new Set<string>();
  /** Shared bounded sparse byte cache reused across seeks, loop:'one', and recent tracks. */
  private readonly songCache = new SongCache();
  /** Optional persistent Cache API chunk cache (enabled by default; opt-out via `gapless.diskCache: false`). */
  private readonly diskCache?: ChunkDiskCache;
  /** Bounded URL -> duration cache so returning to an already-loaded track never flashes indeterminate duration. */
  private readonly knownDurations = new Map<string, number>();

  constructor(
    private nextUrl: () => string | undefined,
    private mediaEvents: readonly string[],
    private sampleRate?: number,
    private systemControls = false,
    diskCacheOption?: boolean | DiskCacheOptions,
  ) {
    super();
    this.diskCache = resolveDiskCache(diskCacheOption);
  }

  private emit(name: string) {
    this.dispatchEvent(new Event(name));
  }

  private rememberDuration(url: string, duration: number) {
    if (!url || !Number.isFinite(duration) || duration <= 0) return;
    if (this.knownDurations.has(url)) this.knownDurations.delete(url);
    this.knownDurations.set(url, duration);
    if (this.knownDurations.size > 64) {
      const oldest = this.knownDurations.keys().next().value;
      if (oldest !== undefined) this.knownDurations.delete(oldest);
    }
  }

  private createTrack(url: string): StreamTrack {
    return {
      url,
      duration: this.knownDurations.get(url) ?? 0,
      bufferedSeconds: 0,
      baseTime: 0,
      playedFrames: 0,
      statusCtxTime: 0,
      queuedFrames: 0,
      endedInWorklet: false,
      preloadAttempts: 0,
      underrun: false,
      waitingPublic: false,
      awaitingAudio: false,
      awaitingFirstFrame: false,
      cachedSeek: false,
      streamFailed: false,
    };
  }

  private clearWaitingGrace() {
    clearTimeout(this.waitingGraceTimer);
    this.waitingGraceTimer = undefined;
    this.waitingDeferredTrackId = undefined;
  }

  private rebufferFramesFor(track?: StreamTrack): number | undefined {
    if (!this.ctx) return undefined;
    const seconds = track?.stream?.isAheadCached ? CACHED_REBUFFER_SECONDS : REBUFFER_SECONDS;
    return Math.ceil(seconds * this.ctx.sampleRate);
  }

  private syncWorkletRebuffer(track?: StreamTrack) {
    if (!track || track.workletId === undefined || !this.worklet) return;
    const frames = this.rebufferFramesFor(track);
    if (frames === undefined || track.rebufferFrames === frames) return;
    track.rebufferFrames = frames;
    this.postWorklet({ type: 'rebuffer', rebufferFrames: frames });
  }

  private resetWorklet(track?: StreamTrack, bufferFrames?: number, notifyStart = false) {
    const minTrackId = this.nextTrackId++;
    const rebufferFrames = track ? this.rebufferFramesFor(track) : undefined;
    if (track) {
      track.workletId = minTrackId;
      track.rebufferFrames = rebufferFrames;
    }
    const msg: Record<string, unknown> = { type: 'reset', minTrackId };
    if (bufferFrames !== undefined) msg.bufferFrames = bufferFrames;
    if (rebufferFrames !== undefined) msg.rebufferFrames = rebufferFrames;
    if (notifyStart) msg.notifyStart = true;
    this.postWorklet(msg);
  }

  private releaseTrack(t?: StreamTrack) {
    t?.stream?.abort();
  }

  /** True while handing off synchronously to a pre-rendered gapless successor already sounding in the worklet. */
  get isGaplessTransition(): boolean {
    if (this.adoptingGapless) return true;
    return Boolean(
      this.advancing &&
        this.playing &&
        this.next?.workletId !== undefined &&
        (this.advancingNextId === undefined || this.next.workletId === this.advancingNextId),
    );
  }

  /** True when a silent HTMLAudioElement carrier holds Chromium's MediaSession alive across pauses. */
  get hasSilentCarrier() {
    return Boolean(this.carrierUrl && this.output && !this.native);
  }

  get src() {
    return this.current?.url ?? '';
  }

  set src(url: string) {
    ++this.playRevision;
    const wasPlaying = this.playing;
    if (!url) this.output?.pause();
    clearTimeout(this.preloadTimer);

    // APlayer selects the successor synchronously in its ended handler. Adopt the
    // stream already sounding in the AudioWorklet; a manual switch starts from zero.
    const candidate = this.next?.url === url ? this.next : undefined;
    const adoptPlaying =
      this.advancing &&
      candidate?.workletId !== undefined &&
      (this.advancingNextId === undefined || candidate.workletId === this.advancingNextId);
    const reusePreloaded =
      !adoptPlaying &&
      !!candidate &&
      candidate.workletId === undefined &&
      !!candidate.stream?.isReady;

    this.releaseTrack(this.current);
    if (this.next && this.next !== candidate) this.releaseTrack(this.next);
    if (candidate && !adoptPlaying && !reusePreloaded) {
      this.releaseTrack(candidate);
    }

    this.next = undefined;
    if (adoptPlaying && candidate) {
      // The successor is already sounding in the worklet. A pause that landed between
      // the worklet's boundary and this handler must stay paused: play() resumes it.
      this.current = candidate;
      this.current.bufferedSeconds = this.current.stream?.bufferedSeconds ?? 0;
      this.playing = wasPlaying;
      candidate.stream?.setCallbacks(this.makeActiveCallbacks(candidate));
      if (wasPlaying) this.postWorklet({ type: 'play' });
      else candidate.stream?.setPaused(true);
    } else {
      this.current =
        reusePreloaded && candidate ? candidate : url ? this.createTrack(url) : undefined;
      if (this.current) this.current.bufferedSeconds = this.current.stream?.bufferedSeconds ?? 0;
      this.playing = false;
      this.postWorklet({ type: 'pause' });
      this.resetWorklet();
    }

    this.stopTick();
    this.clearWaitingGrace();
    this.clearContextStall();
    this.releaseNative();
    const gaplessAdopt = Boolean(adoptPlaying);
    if (gaplessAdopt) this.adoptingGapless = true;
    try {
      this.emit('emptied');
      this.emit('durationchange');
      this.emit('timeupdate');
      if (this.playing) this.didStart();
    } finally {
      if (gaplessAdopt) this.adoptingGapless = false;
    }
  }

  get currentSrc() {
    return this.native?.currentSrc || this.src;
  }

  get duration() {
    return this.native?.duration ?? this.current?.duration ?? 0;
  }

  get readyState() {
    if (this.native) return this.native.readyState;
    const t = this.current;
    if (!t?.stream?.isReady) return 0;
    return t.underrun ? 2 : 4;
  }

  get paused() {
    return this.native?.paused ?? !this.playing;
  }

  get seeking() {
    return this.native?.seeking ?? false;
  }

  get ended() {
    return this.native?.ended ?? this.advancing;
  }

  get playbackRate() {
    return this.native?.playbackRate ?? 1;
  }

  get buffered() {
    if (this.native) return this.native.buffered;
    const t = this.current;
    const raw =
      t?.stream?.bufferedRanges ??
      (t && t.bufferedSeconds > 0 ? [[0, t.bufferedSeconds] as const] : []);
    const ranges: Array<readonly [number, number]> = [];
    for (const [start, end] of raw) {
      const s = Math.max(0, t && t.duration > 0 ? Math.min(t.duration, start) : start);
      const e = Math.max(s, t && t.duration > 0 ? Math.min(t.duration, end) : end);
      if (e > s) ranges.push([s, e]);
    }
    return {
      length: ranges.length,
      start: (index = 0) => {
        if (index < 0 || index >= ranges.length) {
          throw new DOMException('Index out of range', 'IndexSizeError');
        }
        return ranges[index][0];
      },
      end: (index = 0) => {
        if (index < 0 || index >= ranges.length) {
          throw new DOMException('Index out of range', 'IndexSizeError');
        }
        return ranges[index][1];
      },
    };
  }

  private trackPosition(t: StreamTrack): number {
    const pos = t.baseTime + (this.ctx ? t.playedFrames / this.ctx.sampleRate : 0);
    return t.duration > 0 ? Math.min(t.duration, pos) : pos;
  }

  /** Hardware audio output pipeline latency in seconds (0 when unavailable). */
  private outputLatency(ctx: AudioContext): number {
    if (typeof ctx.getOutputTimestamp !== 'function') return 0;
    const stamp = ctx.getOutputTimestamp();
    if (
      typeof stamp?.performanceTime !== 'number' ||
      typeof stamp.contextTime !== 'number' ||
      !(stamp.performanceTime > 0) ||
      !(stamp.contextTime >= 0)
    ) {
      return 0;
    }
    const heard = stamp.contextTime + Math.max(0, performance.now() - stamp.performanceTime) / 1000;
    const latency = ctx.currentTime - heard;
    return latency > 0 && latency < 1 ? latency : 0;
  }

  get currentTime() {
    if (this.native) return this.native.currentTime;
    const t = this.current;
    if (!t) return 0;
    if (!this.playing && t.pausedDisplayTime !== undefined) {
      return t.duration > 0 ? Math.min(t.duration, t.pausedDisplayTime) : t.pausedDisplayTime;
    }
    const base = t.baseTime + (this.ctx ? t.playedFrames / this.ctx.sampleRate : 0);
    let raw = base;
    if (
      this.playing &&
      t.workletId !== undefined &&
      !t.awaitingFirstFrame &&
      this.ctx &&
      t.statusCtxTime > 0
    ) {
      const elapsed = Math.max(0, this.ctx.currentTime - t.statusCtxTime);
      const maxRendered = base + t.queuedFrames / this.ctx.sampleRate;
      const heard = base + elapsed - this.outputLatency(this.ctx);
      // Hardware output lags render time by outputLatency, so audible time keeps draining
      // smoothly up to `base` (during underrun) or `maxRendered` (normal playback).
      const ceiling = t.underrun ? base : maxRendered;
      raw = Math.max(t.baseTime, Math.min(ceiling, heard));
    }
    return t.duration > 0 ? Math.min(t.duration, raw) : raw;
  }

  get seekGeneration() {
    return this.seekRevision;
  }

  set currentTime(time: number) {
    if (this.inSeeking) {
      if (this.current && Number.isFinite(time)) {
        ++this.seekRevision;
        this.pendingSeeking = { track: this.current, time };
      }
      return;
    }
    if (this.native) {
      ++this.seekRevision;
      ++this.committedSeekRevision;
      this.native.currentTime = time;
      return;
    }
    const initial = this.current;
    if (!initial || !Number.isFinite(time)) return;
    let t: StreamTrack = initial;
    let seekRev = ++this.seekRevision;
    this.inSeeking = true;
    this.pendingSeeking = undefined;
    let reentrant: { track: StreamTrack; time: number } | undefined;
    try {
      this.emit('seeking');
      reentrant = this.pendingSeeking as { track: StreamTrack; time: number } | undefined;
    } finally {
      this.inSeeking = false;
      this.pendingSeeking = undefined;
    }
    const nativeAfter = this.native as HTMLAudioElement | undefined;
    if (reentrant) {
      if (this.current !== reentrant.track) return;
      if (nativeAfter) {
        ++this.seekRevision;
        ++this.committedSeekRevision;
        nativeAfter.currentTime = reentrant.time;
        return;
      }
      t = reentrant.track;
      time = reentrant.time;
      seekRev = this.seekRevision;
    } else if (this.current !== t || this.seekRevision !== seekRev) {
      return;
    } else if (nativeAfter) {
      ++this.seekRevision;
      ++this.committedSeekRevision;
      nativeAfter.currentTime = Math.max(0, time);
      return;
    }

    const clamped = Math.max(0, t.duration > 0 ? Math.min(time, t.duration) : time);

    // Plan the seek first: when the stream cannot seek, keep playing and preload timers undisturbed.
    const landed = t.stream?.audioFormat ? t.stream.seek(clamped) : null;
    if (t.stream && landed !== null) {
      const committedRev = ++this.committedSeekRevision;
      const wasAwaitingAudio = t.awaitingAudio;
      clearTimeout(this.preloadTimer);
      this.clearWaitingGrace();
      t.pausedDisplayTime = undefined;
      t.endedInWorklet = false;
      t.streamFailed = false;
      t.pendingSeek = undefined;
      t.playedFrames = 0;
      t.queuedFrames = 0;
      t.underrun = false;
      t.awaitingAudio = false;
      t.awaitingFirstFrame = true;
      t.cachedSeek = landed.cached;

      // If a successor had already been flushed into the worklet, reset it cleanly so it can be re-attached.
      if (this.next?.workletId !== undefined) {
        this.releaseTrack(this.next);
        this.next = undefined;
      }

      t.baseTime = landed.time;
      t.bufferedSeconds = t.stream.bufferedSeconds;
      t.statusCtxTime = this.ctx?.currentTime ?? 0;

      const startFrames =
        landed.cached && this.ctx
          ? Math.ceil(CACHED_SEEK_BUFFER_SECONDS * this.ctx.sampleRate)
          : undefined;

      if (this.playing && this.worklet && t.workletId !== undefined) {
        // Allocate a fresh worklet generation so any in-flight chunks from before the seek are ignored.
        // The stream only pushes after an await, so assigning the id now is race-free.
        const ctxSuspended = Boolean(this.ctx && this.ctx.state !== 'running');
        const uncached = !landed.cached;
        const waitForFirstFrame =
          wasAwaitingAudio || t.waitingPublic || this.contextStalled || ctxSuspended;
        t.underrun = uncached;
        t.awaitingAudio = waitForFirstFrame;
        t.awaitingFirstFrame = true;
        this.resetWorklet(t, startFrames, true);
        if (!waitForFirstFrame) this.waitingDeferredTrackId = t.workletId;
        t.stream.setCallbacks(this.makeActiveCallbacks(t));
        t.stream.activate();
        t.stream.setPaused(false);
        this.postWorklet({ type: 'play' });
        this.refreshNext();
      } else {
        t.awaitingAudio = true;
        t.awaitingFirstFrame = true;
        t.cachedSeek = landed.cached;
        if (!this.playing) {
          this.resetWorklet(
            t.workletId !== undefined ? t : undefined,
            startFrames,
            t.workletId !== undefined,
          );
          t.stream.setPaused(true);
        }
      }
      this.emit('timeupdate');
      if (this.current !== t || this.committedSeekRevision !== committedRev || this.native) return;
      this.emit('seeked');
      return;
    }

    if (!t.stream?.audioFormat) {
      // Format is not yet known (initial start or mid-version-restart): store target to apply on format ready,
      // and defer `seeked` until the format confirms a valid seek plan.
      ++this.committedSeekRevision;
      t.pendingSeek = clamped;
      if (t.workletId === undefined) {
        t.pausedDisplayTime = undefined;
        t.baseTime = clamped;
        t.playedFrames = 0;
      }
      this.emit('timeupdate');
      return;
    }

    // Stream has a known format that cannot produce a seek plan (e.g. unindexed FLAC with unknown length):
    // keep playback undisturbed and resync UI to the real position instead of faking a jump.
    this.emit('timeupdate');
  }

  get volume() {
    return this.level;
  }

  set volume(value: number) {
    this.level = value;
    this.syncVolume();
  }

  get muted() {
    return this.silent;
  }

  set muted(value: boolean) {
    this.silent = value;
    this.syncVolume();
  }

  private syncVolume() {
    if (this.gain) this.gain.gain.value = this.silent ? 0 : this.level;
    if (this.native) {
      this.native.volume = this.level;
      this.native.muted = this.silent;
    }
  }

  private postWorklet(msg: Record<string, unknown>, transfer?: Transferable[]) {
    if (!this.worklet) return;
    if (transfer) this.worklet.port.postMessage(msg, transfer);
    else this.worklet.port.postMessage(msg);
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      // Music needs no low-latency output: larger device buffers ride out main-thread
      // and audio-thread hiccups that would otherwise crackle.
      const ctx = new AudioContext({ sampleRate: this.sampleRate, latencyHint: 'playback' });
      this.ctx = ctx;
      ctx.addEventListener('statechange', () => this.onContextState(ctx));
      this.gain = this.ctx.createGain();
      // WebKit routes system next/previous commands through a media element.
      // Feed it the actual, continuous mix so scheduled tracks share one clock and one output.
      if (
        this.systemControls &&
        navigator.mediaSession &&
        (navigator as Navigator & { audioSession?: unknown }).audioSession &&
        typeof this.ctx.createMediaStreamDestination === 'function'
      ) {
        const destination = this.ctx.createMediaStreamDestination();
        const output = new Audio();
        output.srcObject = destination.stream;
        output.addEventListener('pause', () => {
          if (this.output === output && this.playing && !this.native && !this.contextStalled) {
            void output.play().catch(() => {});
          }
        });
        this.output = output;
        this.gain.connect(destination);
      } else {
        this.gain.connect(this.ctx.destination);
        if (
          this.systemControls &&
          navigator.mediaSession &&
          typeof URL.createObjectURL === 'function'
        ) {
          this.carrierUrl = createSilentCarrierUrl();
          const carrier = new Audio(this.carrierUrl);
          carrier.loop = true;
          this.output = carrier;
        }
      }
      this.syncVolume();
    }
    return this.ctx;
  }

  private clearContextStall() {
    clearTimeout(this.contextStallTimer);
    this.contextStallTimer = undefined;
    this.contextStalled = false;
  }

  /**
   * The system may suspend or (in WebKit) interrupt the context while we play, e.g.
   * on an output device change or another app taking the audio session. Report it as
   * buffering and try to resume; if it stays stalled past RESUME_TIMEOUT, continue natively.
   */
  private onContextState(ctx: AudioContext) {
    if (this.ctx !== ctx) return;
    if (ctx.state === 'running') {
      clearTimeout(this.contextStallTimer);
      this.contextStallTimer = undefined;
      if (this.playing && !this.native && this.output?.paused) {
        void this.output.play().catch(() => {});
      }
      // Only a stall reported below ends here; the first start reports through didStart().
      if (!this.contextStalled) return;
      this.contextStalled = false;
      if (
        this.playing &&
        !this.native &&
        this.current?.workletId !== undefined &&
        !this.current.underrun &&
        !this.current.awaitingAudio
      ) {
        this.current.waitingPublic = false;
        this.emit('playing');
      }
    } else if (ctx.state !== 'closed' && this.playing && !this.native && !this.contextStalled) {
      this.contextStalled = true;
      this.clearWaitingGrace();
      if (this.current) this.current.waitingPublic = true;
      this.emit('waiting');
      void ctx.resume().catch(() => {});
      const stalledTrack = this.current;
      const revision = this.playRevision;
      clearTimeout(this.contextStallTimer);
      this.contextStallTimer = window.setTimeout(() => {
        this.contextStallTimer = undefined;
        if (
          this.contextStalled &&
          this.ctx === ctx &&
          ctx.state !== 'running' &&
          this.playing &&
          !this.native &&
          this.current === stalledTrack &&
          this.playRevision === revision &&
          stalledTrack
        ) {
          this.contextStalled = false;
          this.continueNatively(stalledTrack);
        }
      }, RESUME_TIMEOUT);
    }
  }

  private ensureWorklet(ctx: AudioContext): Promise<AudioWorkletNode> {
    if (this.worklet) return Promise.resolve(this.worklet);
    if (!this.workletReady) {
      const ready = (async () => {
        if (!ctx.audioWorklet || typeof AudioWorkletNode !== 'function') {
          throw new UnsupportedStreamError('AudioWorklet is unavailable');
        }
        if (!this.workletModuleReady) {
          if (this.workletUrl) {
            URL.revokeObjectURL(this.workletUrl);
            this.workletUrl = undefined;
          }
          const url = URL.createObjectURL(
            new Blob([STREAM_WORKLET_CODE], { type: 'text/javascript' }),
          );
          this.workletUrl = url;
          const mod = ctx.audioWorklet.addModule(url).catch((error: unknown) => {
            URL.revokeObjectURL(url);
            if (this.workletUrl === url) this.workletUrl = undefined;
            if (this.workletModuleReady === mod) this.workletModuleReady = undefined;
            throw error;
          });
          this.workletModuleReady = mod;
        }
        await this.workletModuleReady;
        if (this.ctx !== ctx || !this.gain) {
          throw new Error('AudioContext closed during worklet initialization');
        }
        const node = new AudioWorkletNode(ctx, STREAM_WORKLET_NAME, {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => {
          this.onWorkletMessage(data);
        };
        node.onprocessorerror = () => {
          this.onWorkletError(node);
        };
        node.connect(this.gain);
        this.worklet = node;
        return node;
      })().catch((error: unknown) => {
        if (this.workletReady === ready) this.workletReady = undefined;
        throw error;
      });
      this.workletReady = ready;
    }
    return this.workletReady;
  }

  private onWorkletError(node: AudioWorkletNode) {
    if (this.worklet !== node) return;
    node.onprocessorerror = null;
    node.port.onmessage = null;
    try {
      node.disconnect();
    } catch {
      /* Already disconnected. */
    }
    this.worklet = undefined;
    this.workletReady = undefined;
    if (this.next?.workletId !== undefined) {
      this.releaseTrack(this.next);
      this.next = undefined;
    }
    const t = this.current;
    if (!this.native && t) {
      this.clearWaitingGrace();
      this.clearContextStall();
      const confirmedPos = this.trackPosition(t);
      if (this.playing) {
        this.startNative(t, this.playRevision, false, confirmedPos).catch(() => {});
      } else {
        t.stream?.abort();
        t.stream = undefined;
        t.workletId = undefined;
        t.endedInWorklet = false;
        t.queuedFrames = 0;
        t.playedFrames = 0;
        t.baseTime = confirmedPos;
        t.pausedDisplayTime = confirmedPos;
        t.awaitingAudio = true;
        t.awaitingFirstFrame = true;
        t.cachedSeek = false;
      }
    }
  }

  private onWorkletMessage(msg: WorkletMessage) {
    if (this.native) return;
    const t = this.current;

    if (msg.type === 'status') {
      if (t && msg.trackId === t.workletId) {
        if (this.playing || msg.playedFrames >= t.playedFrames) {
          const progressed = msg.playedFrames !== t.playedFrames;
          t.playedFrames = msg.playedFrames;
          if (msg.playedFrames > 0) {
            t.awaitingFirstFrame = false;
            t.cachedSeek = false;
          }
          // During underrun keep the initial underrun timestamp intact while playedFrames
          // is unchanged so outputLatency drain finishes smoothly instead of resetting.
          if (!t.underrun || progressed) {
            t.statusCtxTime = msg.contextTime;
          }
        }
        if (
          msg.playedFrames > 0 &&
          this.waitingDeferredTrackId === msg.trackId &&
          this.waitingGraceTimer === undefined
        ) {
          // Seek rendered cleanly before any underrun; disarm startup grace for later real stalls.
          this.waitingDeferredTrackId = undefined;
        }
        t.queuedFrames = msg.queuedFrames;
        t.stream?.notifyQueuedFrames(msg.queuedFrames);
      }
      if (this.next && msg.nextTrackId === this.next.workletId) {
        this.next.queuedFrames = msg.nextQueuedFrames;
        this.next.stream?.notifyQueuedFrames(msg.nextQueuedFrames);
      }
      return;
    }

    if (msg.type === 'underrun') {
      if (!t || msg.trackId !== t.workletId || !this.playing) return;
      this.syncWorkletRebuffer(t);
      t.underrun = true;
      t.playedFrames = msg.playedFrames;
      t.statusCtxTime = msg.contextTime;
      // Everything the failed stream delivered has now been heard.
      if (t.streamFailed) {
        this.clearWaitingGrace();
        return this.continueNatively(t);
      }
      if (t.waitingPublic || this.waitingGraceTimer !== undefined) return;
      if (this.waitingDeferredTrackId === msg.trackId && msg.playedFrames === 0) {
        const trackId = msg.trackId;
        this.waitingGraceTimer = window.setTimeout(() => {
          this.waitingGraceTimer = undefined;
          if (
            this.waitingDeferredTrackId === trackId &&
            this.current === t &&
            t.workletId === trackId &&
            t.underrun &&
            this.playing &&
            !this.native
          ) {
            this.waitingDeferredTrackId = undefined;
            t.waitingPublic = true;
            this.emit('waiting');
          }
        }, SEEK_WAIT_GRACE_MS);
        return;
      }
      if (this.waitingDeferredTrackId === msg.trackId) {
        this.waitingDeferredTrackId = undefined;
      }
      t.waitingPublic = true;
      this.emit('waiting');
      return;
    }

    if (msg.type === 'resumed') {
      if (t && msg.trackId === t.workletId) {
        const needsPlaying = t.waitingPublic || t.awaitingAudio;
        this.clearWaitingGrace();
        t.underrun = false;
        t.awaitingAudio = false;
        t.awaitingFirstFrame = false;
        t.cachedSeek = false;
        t.playedFrames = msg.playedFrames;
        t.statusCtxTime = msg.contextTime;
        if (this.playing && !this.contextStalled && this.ctx?.state === 'running') {
          if (needsPlaying) {
            t.waitingPublic = false;
            this.emit('playing');
          } else {
            this.emit('timeupdate');
          }
        }
      }
      return;
    }

    if (msg.type === 'trackEnded') {
      if (!t || msg.trackId !== t.workletId) return;
      this.clearWaitingGrace();
      t.playedFrames = msg.playedFrames;
      t.statusCtxTime = msg.contextTime;
      if (this.next && msg.nextTrackId === this.next.workletId) {
        this.next.statusCtxTime = msg.contextTime;
      }
      this.advancing = true;
      this.advancingNextId = msg.nextTrackId || undefined;
      try {
        this.emit('ended');
      } finally {
        this.advancing = false;
        this.advancingNextId = undefined;
      }
    }
  }

  private pushPcm(trackId: number, channels: Float32Array[], frames: number) {
    const transfer = Array.from(new Set(channels.map((c) => c.buffer)));
    this.postWorklet({ type: 'push', trackId, channels, frames }, transfer);
  }

  private makeActiveCallbacks(t: StreamTrack) {
    return {
      onFormat: (fmt: { duration?: number }) => {
        if (this.current !== t) return;
        const hasDuration = Boolean(fmt.duration && fmt.duration > 0);
        if (hasDuration && fmt.duration) {
          t.duration = fmt.duration;
          this.rememberDuration(t.url, fmt.duration);
        }
        // Apply a seek requested before the format was known (initial start or version reset)
        // BEFORE emitting `durationchange` so MediaSession never publishes a rejected preview target.
        let pendingLanded: ReturnType<TrackStream['seek']> | undefined;
        let pendingSeekRev: number | undefined;
        if (t.pendingSeek !== undefined && t.stream?.audioFormat) {
          const target = Math.max(
            0,
            t.duration > 0 ? Math.min(t.pendingSeek, t.duration) : t.pendingSeek,
          );
          t.pendingSeek = undefined;
          if (t.workletId !== undefined) {
            this.currentTime = target;
            if (this.current !== t) return;
            if (hasDuration) {
              this.emit('durationchange');
              if (this.current !== t) return;
            }
            if (this.playing) this.refreshNext();
            return;
          }
          pendingSeekRev = ++this.committedSeekRevision;
          ++this.seekRevision;
          pendingLanded = t.stream.seek(target);
          if (pendingLanded !== null) {
            clearTimeout(this.preloadTimer);
            this.clearWaitingGrace();
            t.pausedDisplayTime = undefined;
            t.endedInWorklet = false;
            t.streamFailed = false;
            t.playedFrames = 0;
            t.queuedFrames = 0;
            t.baseTime = pendingLanded.time;
            t.bufferedSeconds = t.stream.bufferedSeconds;
            t.awaitingAudio = true;
            t.awaitingFirstFrame = true;
            t.cachedSeek = pendingLanded.cached;
          } else {
            // Unseekable stream (e.g. unindexed FLAC with unknown length): reset to real 0s, do not emit `seeked`.
            t.pausedDisplayTime = undefined;
            t.baseTime = 0;
            t.playedFrames = 0;
          }
        }
        if (hasDuration) {
          this.emit('durationchange');
          if (this.current !== t) return;
          if (this.playing) this.refreshNext();
        }
        if (pendingSeekRev !== undefined) {
          if (this.current !== t || this.committedSeekRevision !== pendingSeekRev || this.native) {
            return;
          }
          this.emit('timeupdate');
          if (pendingLanded !== null) {
            if (
              this.current !== t ||
              this.committedSeekRevision !== pendingSeekRev ||
              this.native
            ) {
              return;
            }
            this.emit('seeked');
          }
        }
      },
      onPcm: (channels: Float32Array[], frames: number) => {
        if (this.current !== t || t.workletId === undefined) return;
        t.queuedFrames += frames;
        this.pushPcm(t.workletId, channels, frames);
      },
      onProgress: (bufferedSeconds: number) => {
        if (this.current !== t) return;
        t.bufferedSeconds = bufferedSeconds;
        this.syncWorkletRebuffer(t);
        this.emit('progress');
      },
      onEnd: () => {
        if (this.current !== t || t.workletId === undefined || t.streamFailed) return;
        const handoff = t.handoffResampler;
        t.handoffResampler = undefined;
        const lookahead =
          handoff &&
          this.next &&
          this.next.workletId === undefined &&
          this.next.stream?.isReady &&
          !this.next.stream.isFailed &&
          !this.native &&
          this.playing &&
          this.next.stream.canAdoptResampler(handoff)
            ? this.next.stream.peekLeadingPcm(handoff.halfTaps)
            : null;
        if (handoff) {
          // Emit ALL of this track's own boundary samples under its own workletId before endTrack:
          // with successor lookahead when handing off, or normal edge-clamp flush otherwise.
          const tail = lookahead ? handoff.finishSegmentWithLookahead(lookahead) : handoff.flush();
          if (tail && (tail[0]?.length ?? 0) > 0) {
            t.queuedFrames += tail[0].length;
            this.pushPcm(t.workletId, tail, tail[0].length);
          }
        }
        t.endedInWorklet = true;
        this.postWorklet({ type: 'endTrack', trackId: t.workletId });
        this.attachNextToWorklet(lookahead ? handoff : undefined);
      },
      takeResampler: (resampler: StreamingResampler) => {
        const next = this.next;
        if (
          this.current !== t ||
          t.workletId === undefined ||
          t.streamFailed ||
          !next ||
          next.workletId !== undefined ||
          !next.stream?.isReady ||
          next.stream.isFailed ||
          this.native ||
          !this.playing ||
          !next.stream.canAdoptResampler(resampler) ||
          !next.stream.peekLeadingPcm(resampler.halfTaps)
        ) {
          return false;
        }
        t.handoffResampler = resampler;
        return true;
      },
      onReset: (time: number) => {
        if (this.current !== t || t.workletId === undefined) return;
        this.clearWaitingGrace();
        t.pausedDisplayTime = undefined;
        t.endedInWorklet = false;
        t.streamFailed = false;
        t.playedFrames = 0;
        t.queuedFrames = 0;
        t.underrun = false;
        t.cachedSeek = false;
        t.baseTime = Math.max(0, time);
        t.statusCtxTime = this.ctx?.currentTime ?? 0;
        if (this.next?.workletId !== undefined) {
          this.releaseTrack(this.next);
          this.next = undefined;
        }
        const waitForFirstFrame = this.playing;
        t.awaitingAudio = waitForFirstFrame;
        t.awaitingFirstFrame = waitForFirstFrame;
        this.resetWorklet(t, undefined, waitForFirstFrame);
        if (this.playing) this.postWorklet({ type: 'play' });
      },
      onError: (error: unknown) => {
        if (this.current !== t) return;
        if (error instanceof UnsupportedStreamError) this.nativeOnlyUrls.add(t.url);
        if (t.workletId === undefined) return;
        this.markStreamFailed(t, error);
      },
      getQueuedFrames: () => t.queuedFrames,
      getPlaybackTime: () => (this.current === t ? this.currentTime : this.trackPosition(t)),
    };
  }

  private makePreloadCallbacks(next: StreamTrack) {
    return {
      onFormat: (fmt: { duration?: number }) => {
        if (this.next !== next) return;
        if (fmt.duration && fmt.duration > 0) {
          next.duration = fmt.duration;
          this.rememberDuration(next.url, fmt.duration);
        }
      },
      onPcm: (channels: Float32Array[], frames: number) => {
        if (this.next !== next || next.workletId === undefined) return;
        next.queuedFrames += frames;
        this.pushPcm(next.workletId, channels, frames);
      },
      onProgress: (bufferedSeconds: number) => {
        if (this.next !== next) return;
        next.bufferedSeconds = bufferedSeconds;
      },
      onEnd: () => {
        if (this.next !== next || next.workletId === undefined || next.streamFailed) return;
        next.endedInWorklet = true;
        this.postWorklet({ type: 'endTrack', trackId: next.workletId });
      },
      onReset: () => {
        if (this.next !== next || next.workletId === undefined) return;
        if (this.current?.workletId !== undefined) {
          this.postWorklet({
            type: 'dropAfter',
            trackId: this.current.workletId,
            dropId: next.workletId,
          });
        }
        this.releaseTrack(next);
        this.next = undefined;
        if (this.playing) this.refreshNext();
      },
      onError: (error: unknown) => {
        if (this.next !== next) return;
        if (next.workletId !== undefined) {
          // Part of it is already queued behind the current track: play that, then go native.
          next.preloadAttempts = 2;
          this.markStreamFailed(next, error);
          return;
        }
        if (error instanceof UnsupportedStreamError) {
          this.nativeOnlyUrls.add(next.url);
          next.preloadAttempts = 2;
          return;
        }
        if (next.preloadAttempts < 2 && isRetryableStreamError(error) && !this.paused) {
          next.stream = undefined;
          this.preloadTimer = window.setTimeout(() => this.refreshNext(), RETRY_DELAY);
        } else {
          next.preloadAttempts = 2;
        }
      },
      getQueuedFrames: () => next.queuedFrames,
    };
  }

  /**
   * A stream already feeding the worklet failed after its own reconnect attempts.
   * Its queued audio still plays; the worklet's underrun then hands the track to a
   * media element at that exact position instead of cutting the track short.
   */
  private markStreamFailed(t: StreamTrack, error: unknown) {
    if (error instanceof UnsupportedStreamError) this.nativeOnlyUrls.add(t.url);
    t.streamFailed = true;
    if (this.current === t && t.underrun && this.playing) this.continueNatively(t);
  }

  private continueNatively(t: StreamTrack) {
    if (this.native || !this.playing || this.current !== t) return;
    const position = this.currentTime;
    this.startNative(t, this.playRevision, false, position).catch(() => {
      /* The media element reports its own error events. */
    });
  }

  private attachNextToWorklet(inheritedResampler?: StreamingResampler) {
    const t = this.current;
    const next = this.next;
    if (
      !t?.endedInWorklet ||
      !next ||
      next.workletId !== undefined ||
      !next.stream?.isReady ||
      next.stream.isFailed ||
      this.native ||
      !this.playing
    ) {
      return;
    }
    // Always allocate an id strictly above any prior reset's minTrackId (e.g. after a seek on current).
    next.workletId = this.nextTrackId++;
    next.stream.activate(inheritedResampler);
  }

  async play() {
    if (this.native) return this.native.play();
    const t = this.current;
    if (!t) return;
    if (this.playing) {
      // Already playing on paper: if the system suspended or interrupted the context,
      // this gesture is the chance to get it running again.
      this.unlockFallbackInGesture();
      if (this.ctx && this.ctx.state !== 'running') void this.ctx.resume().catch(() => {});
      if (this.output?.paused) void this.output.play().catch(() => {});
      return;
    }
    const revision = ++this.playRevision;
    this.playing = true;
    t.pausedDisplayTime = undefined;
    const awaitingAudio = t.awaitingAudio;
    const cachedSeek = t.cachedSeek;
    t.underrun = awaitingAudio;
    this.emit('play');
    if (revision !== this.playRevision || this.current !== t || !this.playing || this.native) {
      return;
    }

    if (this.nativeOnlyUrls.has(t.url)) {
      t.awaitingAudio = false;
      t.awaitingFirstFrame = false;
      t.cachedSeek = false;
      this.emit('waiting');
      if (revision !== this.playRevision || this.current !== t || !this.playing || this.native) {
        return;
      }
      const startAt = t.pendingSeek ?? this.trackPosition(t);
      t.pendingSeek = undefined;
      return this.startNative(t, revision, false, startAt);
    }

    this.unlockFallbackInGesture();
    const cachedStart =
      !t.stream && !t.pendingSeek && t.baseTime === 0 && this.songCache.contiguousEnd(t.url, 0) > 0;
    if (!t.stream?.isReady || (awaitingAudio && !cachedSeek)) {
      if (cachedStart) {
        // Switching back to a track whose prefix is already in RAM usually decodes in a few ms;
        // defer the loading spinner by SEEK_WAIT_GRACE_MS so cached switches do not flash.
        this.clearWaitingGrace();
        this.waitingGraceTimer = window.setTimeout(() => {
          this.waitingGraceTimer = undefined;
          if (
            this.current === t &&
            this.playing &&
            !this.native &&
            !t.waitingPublic &&
            (t.workletId === undefined || t.awaitingFirstFrame || t.underrun)
          ) {
            t.waitingPublic = true;
            this.emit('waiting');
          }
        }, SEEK_WAIT_GRACE_MS);
      } else {
        t.waitingPublic = true;
        this.emit('waiting');
        if (revision !== this.playRevision || this.current !== t || !this.playing || this.native) {
          return;
        }
      }
    }

    try {
      const ctx = this.ensureContext();
      const workletPromise = this.ensureWorklet(ctx);
      workletPromise.catch(() => {});

      // Start streaming immediately in preload mode so initial chunks decode in
      // parallel with AudioContext unlock and AudioWorklet module registration.
      // A stream that failed after reaching the worklet keeps its queued audio: resuming
      // drains it and the underrun continues natively. Otherwise start a fresh stream.
      if (!t.stream || (t.stream.isFailed && t.workletId === undefined)) {
        t.stream?.abort();
        if (t.baseTime > 0) t.pendingSeek ??= t.baseTime;
        t.workletId = undefined;
        t.endedInWorklet = false;
        t.playedFrames = 0;
        t.queuedFrames = 0;
        t.stream = new TrackStream(
          t.url,
          ctx.sampleRate,
          'preload',
          this.makeActiveCallbacks(t),
          true,
          this.songCache,
          this.diskCache,
        );
        t.stream.start();
      } else {
        t.stream.promoteForeground();
        t.stream.setCallbacks(this.makeActiveCallbacks(t));
        t.stream.setPaused(false);
      }

      // Unlock on the user's gesture, before waiting for network or decode.
      // Only await `output.play()` when `output` carries the real mix (Safari MediaStream);
      // the silent Chromium carrier runs non-blockingly so it never delays or breaks playback.
      const outputPlay = this.carrierUrl
        ? this.output?.play().catch(() => {})
        : this.output?.play();
      await Promise.all([this.unlock(ctx, revision), outputPlay, workletPromise]);
      if (revision !== this.playRevision || !this.playing || this.native) return;

      // Wait ONLY for the first decoded PCM chunk (not the full file!).
      await t.stream.ready;
      if (revision !== this.playRevision || !this.playing || this.native) return;

      if (t.stream.isFailed && t.workletId === undefined) {
        return this.startNative(t, revision, false, t.pendingSeek ?? this.trackPosition(t));
      }

      let pendingSeekLanded: ReturnType<TrackStream['seek']> = null;
      if (t.pendingSeek !== undefined && t.workletId === undefined && t.stream.audioFormat) {
        // A seek requested before the format was known: start from there.
        const target = Math.max(
          0,
          t.duration > 0 ? Math.min(t.pendingSeek, t.duration) : t.pendingSeek,
        );
        t.pendingSeek = undefined;
        pendingSeekLanded = t.stream.seek(target);
        t.baseTime = pendingSeekLanded?.time ?? 0;
        t.bufferedSeconds = t.stream.bufferedSeconds;
        if (pendingSeekLanded !== null) {
          t.cachedSeek = pendingSeekLanded.cached;
        }
        this.emit('timeupdate');
        if (pendingSeekLanded !== null) this.emit('seeked');
        if (revision !== this.playRevision || this.current !== t || !this.playing || this.native) {
          return;
        }
      }

      if (t.workletId === undefined) {
        let latestAwaiting = t.awaitingAudio;
        let latestCachedSeek = t.cachedSeek;
        let hasAudioToRender = !t.stream.isFinished || t.stream.hasPrebufferedAudio;
        let postSeekStart = (pendingSeekLanded !== null || latestAwaiting) && hasAudioToRender;
        let isCachedSeek =
          pendingSeekLanded !== null
            ? pendingSeekLanded.cached
            : latestAwaiting && latestCachedSeek;
        if (postSeekStart && !isCachedSeek && !t.waitingPublic) {
          const seekRev = this.seekRevision;
          t.waitingPublic = true;
          this.emit('waiting');
          if (
            revision !== this.playRevision ||
            this.current !== t ||
            !this.playing ||
            this.native
          ) {
            return;
          }
          if (this.seekRevision !== seekRev) {
            latestAwaiting = t.awaitingAudio;
            latestCachedSeek = t.cachedSeek;
            hasAudioToRender = !t.stream.isFinished || t.stream.hasPrebufferedAudio;
            postSeekStart = latestAwaiting && hasAudioToRender;
            isCachedSeek = latestAwaiting && latestCachedSeek;
          }
        }
        const startFrames =
          (isCachedSeek || (cachedStart && !postSeekStart && t.stream.isAheadCached)) && this.ctx
            ? Math.ceil(CACHED_SEEK_BUFFER_SECONDS * this.ctx.sampleRate)
            : undefined;
        // Wait for the worklet to confirm actual output before emitting `playing` so slow first
        // packets never bounce `waiting -> playing -> waiting -> playing`.
        const awaitStart = hasAudioToRender;
        t.underrun = postSeekStart;
        t.awaitingAudio = awaitStart;
        t.awaitingFirstFrame = awaitStart;
        this.resetWorklet(t, startFrames, awaitStart);
        if (postSeekStart && isCachedSeek && !t.waitingPublic) {
          this.waitingDeferredTrackId = t.workletId;
        }
        t.stream.activate();
      } else if (t.awaitingAudio) {
        const latestCachedSeek = t.cachedSeek;
        if (latestCachedSeek && !t.waitingPublic) this.waitingDeferredTrackId = t.workletId;
      }
      if (!t.underrun && !t.awaitingAudio && !t.awaitingFirstFrame) {
        t.statusCtxTime = ctx.currentTime;
      }
      this.postWorklet({ type: 'play' });
      this.didStart();
    } catch (error) {
      if (revision !== this.playRevision) return;
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        if (this.playing) this.pause();
        throw error;
      }
      if (!this.playing || this.native) return;

      const rememberOnNativeSuccess =
        error instanceof UnsupportedStreamError ||
        (error instanceof TypeError && !(error instanceof AudioHttpError));
      if (error instanceof UnsupportedStreamError) {
        this.nativeOnlyUrls.add(t.url);
      } else if (error instanceof ContextStalledError) {
        console.warn('APlayer: Web Audio output did not start; playing this track natively.');
      }

      return this.startNative(
        t,
        revision,
        rememberOnNativeSuccess,
        t.pendingSeek ?? this.trackPosition(t),
      );
    }
  }

  private ensureFallback(): HTMLAudioElement {
    if (!this.fallback) {
      const audio = new Audio();
      for (const event of this.mediaEvents) {
        // AlbumAudio.set src already owns 'emptied'; ignore teardown events on the reused element.
        if (event === 'emptied') continue;
        audio.addEventListener(event, () => {
          if (this.native !== audio) return;
          if (event === 'playing' && this.fallbackMarkUrl) {
            this.nativeOnlyUrls.add(this.fallbackMarkUrl);
            this.fallbackMarkUrl = undefined;
          }
          if (event === 'play' || event === 'pause') {
            const playing = event === 'play';
            if (this.playing === playing) return;
            this.playing = playing;
          }
          if (
            event === 'durationchange' &&
            this.current &&
            Number.isFinite(audio.duration) &&
            audio.duration > 0
          ) {
            this.rememberDuration(this.current.url, audio.duration);
          }
          this.emit(event);
          if (
            event === 'playing' ||
            event === 'seeked' ||
            event === 'durationchange' ||
            event === 'ratechange'
          ) {
            this.refreshNext();
          }
        });
      }
      this.fallback = audio;
    }
    return this.fallback;
  }

  /**
   * Authorize the reusable fallback element synchronously inside a user gesture so
   * an asynchronous fallback seconds later (e.g. after a stall or interrupted context)
   * is not rejected by WebKit / iOS Safari autoplay policies.
   */
  private unlockFallbackInGesture() {
    if (this.fallbackUnlocked || navigator.userActivation?.hasBeenActive === false) return;
    this.ensureFallback().load();
    this.fallbackUnlocked = true;
  }

  private async startNative(
    t: StreamTrack,
    revision: number,
    markNativeOnPlay: boolean,
    startAt = 0,
  ) {
    if (revision !== this.playRevision || this.current !== t || !this.playing) return;
    this.stopTick();
    this.clearWaitingGrace();
    this.clearContextStall();
    t.stream?.abort();
    t.stream = undefined;
    t.workletId = undefined;
    t.endedInWorklet = false;
    t.pendingSeek = undefined;
    t.awaitingAudio = false;
    t.awaitingFirstFrame = false;
    t.waitingPublic = false;
    t.cachedSeek = false;
    this.postWorklet({ type: 'pause' });
    this.output?.pause();

    const audio = this.ensureFallback();
    this.native = undefined;
    this.fallbackMarkUrl = markNativeOnPlay ? t.url : undefined;
    audio.pause();
    audio.volume = this.level;
    audio.muted = this.silent;
    audio.src = t.url;
    // Before metadata this sets the default playback start position.
    if (startAt > 0) audio.currentTime = startAt;
    this.native = audio;
    this.fallbackUnlocked = true;
    try {
      await audio.play();
    } catch (reason) {
      if (this.native === audio && revision === this.playRevision && this.playing) {
        this.playing = false;
        this.emit('pause');
      }
      throw reason;
    }
  }

  /**
   * Browsers keep resume() pending, rather than rejecting it, while autoplay is blocked.
   * Report that like a media element would, so the player shows the play button again.
   */
  private async unlock(ctx: AudioContext, revision: number) {
    // WebKit treats resume() on a running context as a new playback start and makes the
    // context its current media session. Its Now Playing handler drops `seekto` and reports
    // no seeking support, so a track switch would disable Control Center scrubbing.
    // Read into a local so TypeScript keeps `ctx.state` unnarrowed across the awaits below.
    const initialState: AudioContextState = ctx.state;
    if (initialState === 'running') return;
    // After a user gesture, a slow audio device may take a while to open. Only a page
    // nobody has interacted with yet can be blocked, so only then give up waiting.
    if (navigator.userActivation?.hasBeenActive !== false) {
      let timer: number | undefined;
      await Promise.race([
        ctx.resume(),
        new Promise((resolve) => {
          timer = window.setTimeout(resolve, RESUME_TIMEOUT);
        }),
      ]).finally(() => clearTimeout(timer));
      if (ctx.state !== 'running' && revision === this.playRevision && this.playing) {
        throw new ContextStalledError('AudioContext did not start');
      }
      return;
    }
    let timer: number | undefined;
    await Promise.race([
      ctx.resume(),
      new Promise((resolve) => {
        timer = window.setTimeout(resolve, UNLOCK_TIMEOUT);
      }),
    ]);
    clearTimeout(timer);
    if (ctx.state === 'running' || revision !== this.playRevision || !this.playing) return;
    this.playing = false;
    this.output?.pause();
    this.emit('pause');
    throw new DOMException('Playback requires a user gesture.', 'NotAllowedError');
  }

  pause() {
    ++this.playRevision;
    this.clearWaitingGrace();
    this.clearContextStall();
    this.output?.pause();
    clearTimeout(this.preloadTimer);
    // Keep already-prebuffered successor intact across pauses to avoid redownloading;
    // only pause active network reading on the current track.
    this.current?.stream?.setPaused(true);
    if (this.native) {
      this.stopTick();
      this.native.pause();
      return;
    }
    if (!this.playing) return;
    const audibleNow = this.currentTime;
    if (this.current) {
      this.current.pausedDisplayTime = audibleNow;
      if (this.current.underrun || this.current.awaitingFirstFrame) {
        this.current.awaitingAudio = true;
      }
      this.current.waitingPublic = false;
    }
    if (
      this.current?.workletId !== undefined &&
      !this.current.underrun &&
      !this.current.awaitingFirstFrame &&
      this.ctx &&
      this.current.statusCtxTime > 0
    ) {
      const liveFrames = Math.min(
        this.current.queuedFrames,
        Math.round(
          Math.max(0, this.ctx.currentTime - this.current.statusCtxTime) * this.ctx.sampleRate,
        ),
      );
      this.current.playedFrames += liveFrames;
      this.current.queuedFrames = Math.max(0, this.current.queuedFrames - liveFrames);
      this.current.statusCtxTime = 0;
    } else if (this.current?.awaitingFirstFrame) {
      this.current.statusCtxTime = 0;
    }
    this.playing = false;
    this.postWorklet({ type: 'pause' });
    this.stopTick();
    this.emit('pause');
  }

  refreshNext() {
    clearTimeout(this.preloadTimer);
    const t = this.current;
    const ctx = this.ctx;
    const url = this.nextUrl();

    if (this.next && this.next.url !== url) {
      if (this.next.workletId !== undefined && t?.workletId !== undefined) {
        this.postWorklet({ type: 'dropAfter', trackId: t.workletId, dropId: this.next.workletId });
      }
      this.releaseTrack(this.next);
      this.next = undefined;
    }

    if (!url || !ctx || !t || this.paused || (t.workletId === undefined && !this.native)) return;
    // Do not attempt Web Audio preload for the exact same track currently playing natively.
    if (this.native && url === t.url) return;
    if (this.nativeOnlyUrls.has(url)) return;

    const remaining = this.duration - this.currentTime;
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    if (remaining > PRELOAD_SECONDS) {
      // Do not discard an already-prebuffered successor on a backward seek,
      // only drop it from the worklet queue if it had been attached prematurely.
      if (this.next?.workletId !== undefined) {
        if (t.workletId !== undefined) {
          this.postWorklet({
            type: 'dropAfter',
            trackId: t.workletId,
            dropId: this.next.workletId,
          });
        }
        this.releaseTrack(this.next);
        this.next = undefined;
      }
      this.preloadTimer = window.setTimeout(
        () => this.refreshNext(),
        Math.ceil(((remaining - PRELOAD_SECONDS) * 1000) / this.playbackRate),
      );
      return;
    }

    this.next ??= this.createTrack(url);
    const next = this.next;

    if (next.stream?.isReady && !next.stream.isFailed) {
      if (!this.native) this.attachNextToWorklet();
      return;
    }

    if (next.stream && !next.stream.isFailed) return;
    if (next.preloadAttempts >= 2) return;

    next.preloadAttempts++;
    const stream = new TrackStream(
      next.url,
      ctx.sampleRate,
      'preload',
      this.makePreloadCallbacks(next),
      false,
      this.songCache,
      this.diskCache,
    );
    next.stream = stream;
    stream.start();
    void stream.ready.then(
      () => {
        if (this.next === next && this.current === t && !this.paused) {
          this.attachNextToWorklet();
        }
      },
      () => {
        /* Error handled by onError callback. */
      },
    );
  }

  private didStart() {
    const t = this.current;
    this.emit('durationchange');
    this.emit('progress');
    if (t && !t.underrun && !t.awaitingAudio) {
      t.waitingPublic = false;
      this.emit('playing');
    }
    this.emit('timeupdate');
    this.stopTick();
    // A listener may have paused, switched or destroyed the player.
    if (!this.playing || this.current !== t) return;
    this.tick = window.setInterval(() => this.emit('timeupdate'), 150);
    this.refreshNext();
  }

  private stopTick() {
    window.clearInterval(this.tick);
    this.tick = undefined;
  }

  private releaseNative() {
    const audio = this.native;
    this.native = undefined;
    this.fallbackMarkUrl = undefined;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
  }

  destroy() {
    this.src = '';
    this.songCache.clear();
    this.knownDurations.clear();
    this.clearWaitingGrace();
    this.clearContextStall();
    if (this.fallback) {
      this.fallback.pause();
      this.fallback.removeAttribute('src');
      this.fallback.load();
      this.fallback = undefined;
      this.fallbackUnlocked = false;
    }
    this.postWorklet({ type: 'destroy' });
    this.worklet?.disconnect();
    this.worklet = undefined;
    this.workletModuleReady = undefined;
    this.workletReady = undefined;
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = undefined;
    }
    if (this.output) {
      const stream = this.output.srcObject as MediaStream | null;
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
        this.output.srcObject = null;
      } else {
        this.output.pause();
        this.output.removeAttribute('src');
        this.output.load();
      }
      this.output = undefined;
    }
    if (this.carrierUrl) {
      URL.revokeObjectURL(this.carrierUrl);
      this.carrierUrl = undefined;
    }
    if (this.ctx) void this.ctx.close().catch(() => {});
  }
}
