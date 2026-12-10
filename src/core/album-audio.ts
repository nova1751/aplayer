import type { MediaClock } from '../types.js';
import {
  AudioHttpError,
  isRetryableStreamError,
  TrackStream,
  UnsupportedStreamError,
} from './streaming/track-stream.js';
import { STREAM_WORKLET_CODE, STREAM_WORKLET_NAME } from './streaming/worklet-code.js';

type StreamTrack = {
  id: number;
  url: string;
  stream?: TrackStream;
  duration: number;
  bufferedSeconds: number;
  baseTime: number;
  playedFrames: number;
  statusCtxTime: number;
  queuedFrames: number;
  inWorklet: boolean;
  endedInWorklet: boolean;
  preloadAttempts: number;
  underrun: boolean;
};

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
  | { type: 'underrun'; trackId: number }
  | { type: 'resumed'; trackId: number; playedFrames: number; contextTime: number };

/** Longest wait for AudioContext.resume(), before any user gesture, to treat playback as blocked. */
const UNLOCK_TIMEOUT = 1000;
const PRELOAD_SECONDS = 30;
const RETRY_DELAY = 500;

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
  private workletReady?: Promise<AudioWorkletNode>;
  private workletUrl?: string;
  private current?: StreamTrack;
  private next?: StreamTrack;
  private native?: HTMLAudioElement;
  private output?: HTMLAudioElement;
  private playing = false;
  private playRevision = 0;
  private advancing = false;
  private nextTrackId = 1;
  private tick?: number;
  private preloadTimer?: number;
  private level = 1;
  private silent = false;
  /** URLs confirmed to require native playback (unsupported streaming format or CORS-blocked). */
  private readonly nativeOnlyUrls = new Set<string>();

  constructor(
    private nextUrl: () => string | undefined,
    private mediaEvents: readonly string[],
    private sampleRate?: number,
    private systemControls = false,
  ) {
    super();
  }

  private emit(name: string) {
    this.dispatchEvent(new Event(name));
  }

  private createTrack(url: string): StreamTrack {
    return {
      id: this.nextTrackId++,
      url,
      duration: 0,
      bufferedSeconds: 0,
      baseTime: 0,
      playedFrames: 0,
      statusCtxTime: 0,
      queuedFrames: 0,
      inWorklet: false,
      endedInWorklet: false,
      preloadAttempts: 0,
      underrun: false,
    };
  }

  private releaseTrack(t?: StreamTrack) {
    t?.stream?.abort();
  }

  get src() {
    return this.current?.url ?? '';
  }

  set src(url: string) {
    ++this.playRevision;
    if (!url) this.output?.pause();
    clearTimeout(this.preloadTimer);

    // APlayer selects the successor synchronously in its ended handler. Adopt the
    // stream already sounding in the AudioWorklet; a manual switch starts from zero.
    const candidate = this.next?.url === url ? this.next : undefined;
    const adoptPlaying = this.advancing && !!candidate?.inWorklet;
    const reusePreloaded =
      !adoptPlaying && !!candidate && !candidate.inWorklet && !!candidate.stream?.isReady;

    this.releaseTrack(this.current);
    if (this.next && this.next !== candidate) this.releaseTrack(this.next);
    if (candidate && !adoptPlaying && !reusePreloaded) {
      this.releaseTrack(candidate);
    }

    this.next = undefined;
    if (adoptPlaying && candidate) {
      this.current = candidate;
      this.playing = true;
      candidate.stream?.setCallbacks(this.makeActiveCallbacks(candidate));
    } else if (reusePreloaded && candidate) {
      this.current = candidate;
      this.playing = false;
      this.postWorklet({ type: 'pause' });
      this.postWorklet({ type: 'reset', minTrackId: candidate.id });
    } else {
      this.current = url ? this.createTrack(url) : undefined;
      this.playing = false;
      this.postWorklet({ type: 'pause' });
      this.postWorklet({ type: 'reset', minTrackId: this.nextTrackId });
    }

    this.stopTick();
    this.releaseNative();
    this.emit('emptied');
    this.emit('durationchange');
    this.emit('timeupdate');
    if (this.playing) this.didStart();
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
    const end = t
      ? t.duration > 0
        ? Math.min(t.duration, t.bufferedSeconds)
        : t.bufferedSeconds
      : 0;
    return { length: end > 0 ? 1 : 0, end: () => end };
  }

  get currentTime() {
    if (this.native) return this.native.currentTime;
    const t = this.current;
    if (!t) return 0;
    const base = t.baseTime + (this.ctx ? t.playedFrames / this.ctx.sampleRate : 0);
    const live =
      this.playing && t.inWorklet && !t.underrun && this.ctx && t.statusCtxTime > 0
        ? Math.max(0, this.ctx.currentTime - t.statusCtxTime)
        : 0;
    const raw = base + live;
    return t.duration > 0 ? Math.min(t.duration, raw) : raw;
  }

  set currentTime(time: number) {
    if (this.native) {
      this.native.currentTime = time;
      return;
    }
    const t = this.current;
    if (!t || !Number.isFinite(time)) return;
    this.emit('seeking');

    const clamped = Math.max(0, t.duration > 0 ? Math.min(time, t.duration) : time);
    clearTimeout(this.preloadTimer);

    if (t.stream?.audioFormat) {
      // Allocate a fresh worklet trackId so any in-flight chunks from before the seek are ignored.
      t.id = this.nextTrackId++;
      t.endedInWorklet = false;
      t.playedFrames = 0;
      t.queuedFrames = 0;
      t.underrun = false;

      // If a successor had already been flushed into the worklet, reset it cleanly so it can be re-attached.
      if (this.next?.inWorklet) {
        this.releaseTrack(this.next);
        this.next = undefined;
      }

      this.postWorklet({ type: 'reset', minTrackId: t.id });
      const landed = t.stream.seek(clamped);
      t.baseTime = landed ?? clamped;
      t.bufferedSeconds = t.baseTime;
      t.statusCtxTime = this.ctx?.currentTime ?? 0;

      if (this.playing) {
        t.inWorklet = true;
        t.stream.setCallbacks(this.makeActiveCallbacks(t));
        t.stream.activate();
        t.stream.setPaused(false);
        this.postWorklet({ type: 'play' });
        this.refreshNext();
      } else {
        t.stream.setPaused(true);
      }
    } else {
      t.baseTime = clamped;
    }

    this.emit('timeupdate');
    this.emit('seeked');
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
      this.ctx = new AudioContext({ sampleRate: this.sampleRate });
      this.gain = this.ctx.createGain();
      // WebKit routes system next/previous commands through a media element.
      // Feed it the actual, continuous mix so scheduled tracks share one clock and one output.
      if (
        this.systemControls &&
        navigator.mediaSession &&
        'audioSession' in navigator &&
        typeof this.ctx.createMediaStreamDestination === 'function'
      ) {
        const destination = this.ctx.createMediaStreamDestination();
        this.output = new Audio();
        this.output.srcObject = destination.stream;
        this.gain.connect(destination);
      } else {
        this.gain.connect(this.ctx.destination);
      }
      this.syncVolume();
    }
    return this.ctx;
  }

  private ensureWorklet(ctx: AudioContext): Promise<AudioWorkletNode> {
    if (this.worklet) return Promise.resolve(this.worklet);
    this.workletReady ??= (async () => {
      if (!ctx.audioWorklet || typeof AudioWorkletNode !== 'function') {
        throw new UnsupportedStreamError('AudioWorklet is unavailable');
      }
      const url = URL.createObjectURL(new Blob([STREAM_WORKLET_CODE], { type: 'text/javascript' }));
      this.workletUrl = url;
      await ctx.audioWorklet.addModule(url);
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
      node.connect(this.gain);
      this.worklet = node;
      return node;
    })().catch((error: unknown) => {
      this.workletReady = undefined;
      throw error;
    });
    return this.workletReady;
  }

  private onWorkletMessage(msg: WorkletMessage) {
    if (this.native) return;
    const t = this.current;

    if (msg.type === 'status') {
      if (t && msg.trackId === t.id) {
        t.playedFrames = msg.playedFrames;
        t.queuedFrames = msg.queuedFrames;
        t.statusCtxTime = msg.contextTime;
        t.stream?.notifyQueuedFrames(msg.queuedFrames);
      }
      if (this.next && msg.nextTrackId === this.next.id) {
        this.next.queuedFrames = msg.nextQueuedFrames;
        this.next.stream?.notifyQueuedFrames(msg.nextQueuedFrames);
      }
      return;
    }

    if (msg.type === 'underrun') {
      if (t && msg.trackId === t.id && !t.underrun && this.playing) {
        t.underrun = true;
        this.emit('waiting');
      }
      return;
    }

    if (msg.type === 'resumed') {
      if (t && msg.trackId === t.id) {
        t.underrun = false;
        t.playedFrames = msg.playedFrames;
        t.statusCtxTime = msg.contextTime;
        if (this.playing) this.emit('playing');
      }
      return;
    }

    if (msg.type === 'trackEnded') {
      if (!t || msg.trackId !== t.id) return;
      t.playedFrames = msg.playedFrames;
      t.statusCtxTime = msg.contextTime;
      if (this.next && msg.nextTrackId === this.next.id) {
        this.next.statusCtxTime = msg.contextTime;
      }
      this.advancing = true;
      try {
        this.emit('ended');
      } finally {
        this.advancing = false;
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
        if (fmt.duration && fmt.duration > 0) {
          t.duration = fmt.duration;
          this.emit('durationchange');
          if (this.playing) this.refreshNext();
        }
      },
      onPcm: (channels: Float32Array[], frames: number) => {
        if (this.current !== t || !t.inWorklet) return;
        t.queuedFrames += frames;
        this.pushPcm(t.id, channels, frames);
      },
      onProgress: (bufferedSeconds: number) => {
        if (this.current !== t) return;
        t.bufferedSeconds = Math.max(t.bufferedSeconds, bufferedSeconds);
        this.emit('progress');
      },
      onEnd: () => {
        if (this.current !== t || !t.inWorklet) return;
        t.endedInWorklet = true;
        this.postWorklet({ type: 'endTrack', trackId: t.id });
        this.attachNextToWorklet();
      },
      onError: (error: unknown) => {
        if (this.current !== t || !t.inWorklet) return;
        // Post-startup stream failure: end track cleanly or surface error if playback had started.
        if (error instanceof UnsupportedStreamError) {
          this.nativeOnlyUrls.add(t.url);
        }
        t.endedInWorklet = true;
        this.postWorklet({ type: 'endTrack', trackId: t.id });
      },
      getQueuedFrames: () => t.queuedFrames,
    };
  }

  private makePreloadCallbacks(next: StreamTrack) {
    return {
      onFormat: (fmt: { duration?: number }) => {
        if (this.next !== next) return;
        if (fmt.duration && fmt.duration > 0) next.duration = fmt.duration;
      },
      onPcm: (channels: Float32Array[], frames: number) => {
        if (this.next !== next || !next.inWorklet) return;
        next.queuedFrames += frames;
        this.pushPcm(next.id, channels, frames);
      },
      onProgress: (bufferedSeconds: number) => {
        if (this.next !== next) return;
        next.bufferedSeconds = Math.max(next.bufferedSeconds, bufferedSeconds);
      },
      onEnd: () => {
        if (this.next !== next || !next.inWorklet) return;
        next.endedInWorklet = true;
        this.postWorklet({ type: 'endTrack', trackId: next.id });
      },
      onError: (error: unknown) => {
        if (this.next !== next) return;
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

  private attachNextToWorklet() {
    const t = this.current;
    const next = this.next;
    if (
      !t?.endedInWorklet ||
      !next ||
      next.inWorklet ||
      !next.stream?.isReady ||
      next.stream.isFailed ||
      this.native ||
      !this.playing
    ) {
      return;
    }
    next.inWorklet = true;
    next.stream.activate();
  }

  async play() {
    if (this.native) return this.native.play();
    const t = this.current;
    if (!t || this.playing) return;
    const revision = ++this.playRevision;
    this.playing = true;
    this.emit('play');

    if (this.nativeOnlyUrls.has(t.url)) {
      this.emit('waiting');
      return this.startNative(t, revision, false);
    }

    if (!t.stream?.isReady) this.emit('waiting');

    try {
      const ctx = this.ensureContext();
      const workletPromise = this.ensureWorklet(ctx);
      workletPromise.catch(() => {});

      // Start streaming immediately in preload mode so initial chunks decode in
      // parallel with AudioContext unlock and AudioWorklet module registration.
      if (!t.stream || t.stream.isFailed) {
        t.stream?.abort();
        t.inWorklet = false;
        t.endedInWorklet = false;
        t.playedFrames = 0;
        t.queuedFrames = 0;
        t.stream = new TrackStream(
          t.url,
          t.id,
          ctx.sampleRate,
          'preload',
          this.makeActiveCallbacks(t),
          true,
        );
        t.stream.start();
      } else {
        t.stream.setCallbacks(this.makeActiveCallbacks(t));
        t.stream.setPaused(false);
      }

      // Unlock on the user's gesture, before waiting for network or decode.
      await Promise.all([this.unlock(ctx, revision), this.output?.play(), workletPromise]);
      if (revision !== this.playRevision || !this.playing || this.native) return;

      // Wait ONLY for the first decoded PCM chunk (not the full file!).
      await t.stream.ready;
      if (revision !== this.playRevision || !this.playing || this.native) return;

      if (!t.inWorklet) {
        this.postWorklet({ type: 'reset', minTrackId: t.id });
        t.inWorklet = true;
        t.stream.activate();
      }
      t.underrun = false;
      t.statusCtxTime = ctx.currentTime;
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
      }

      return this.startNative(t, revision, rememberOnNativeSuccess);
    }
  }

  private async startNative(t: StreamTrack, revision: number, markNativeOnPlay: boolean) {
    t.stream?.abort();
    t.stream = undefined;
    t.inWorklet = false;
    this.postWorklet({ type: 'pause' });
    this.output?.pause();

    const audio = new Audio();
    this.native = audio;
    for (const event of this.mediaEvents) {
      audio.addEventListener(event, () => {
        if (this.native !== audio) return;
        if (event === 'playing' && markNativeOnPlay) {
          this.nativeOnlyUrls.add(t.url);
        }
        if (event === 'play' || event === 'pause') {
          const playing = event === 'play';
          if (this.playing === playing) return;
          this.playing = playing;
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
    this.syncVolume();
    audio.src = t.url;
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
    // After a user gesture, a slow audio device may take a while to open. Only a page
    // nobody has interacted with yet can be blocked, so only then give up waiting.
    if (navigator.userActivation?.hasBeenActive !== false) {
      await ctx.resume();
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
    this.emit('pause');
    throw new DOMException('Playback requires a user gesture.', 'NotAllowedError');
  }

  pause() {
    ++this.playRevision;
    this.output?.pause();
    clearTimeout(this.preloadTimer);
    // Keep already-prebuffered successor intact across pauses to avoid redownloading;
    // only pause active network reading on the current track.
    this.current?.stream?.setPaused(true);
    if (this.native) {
      this.native.pause();
      return;
    }
    if (!this.playing) return;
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
      if (this.next.inWorklet && t) {
        this.postWorklet({ type: 'dropAfter', trackId: t.id, dropId: this.next.id });
      }
      this.releaseTrack(this.next);
      this.next = undefined;
    }

    if (!url || !ctx || !t || this.paused || (!t.inWorklet && !this.native)) return;
    // Do not attempt Web Audio preload for the exact same track currently playing natively.
    if (this.native && url === t.url) return;
    if (this.nativeOnlyUrls.has(url)) return;

    const remaining = this.duration - this.currentTime;
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    if (remaining > PRELOAD_SECONDS) {
      // Do not discard an already-prebuffered successor on a backward seek,
      // only drop it from the worklet queue if it had been attached prematurely.
      if (this.next?.inWorklet) {
        this.postWorklet({ type: 'dropAfter', trackId: t.id, dropId: this.next.id });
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
      next.id,
      ctx.sampleRate,
      'preload',
      this.makePreloadCallbacks(next),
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
    this.emit('playing');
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
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
  }

  destroy() {
    this.src = '';
    this.postWorklet({ type: 'destroy' });
    this.worklet?.disconnect();
    this.worklet = undefined;
    this.workletReady = undefined;
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = undefined;
    }
    if (this.output) {
      const stream = this.output.srcObject as MediaStream;
      for (const track of stream.getTracks()) track.stop();
      this.output.srcObject = null;
      this.output = undefined;
    }
    if (this.ctx) void this.ctx.close().catch(() => {});
  }
}
