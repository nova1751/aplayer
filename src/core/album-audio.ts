import type { MediaClock } from '../types.js';

/** APlayer's media clock for albums. Only the current and following track are retained. */
type Track = {
  url: string;
  request: AbortController;
  loading?: Promise<AudioBuffer>;
  buffer?: AudioBuffer;
  node?: AudioBufferSourceNode;
  startFrame: number;
  offset: number;
};

/** Longest wait for AudioContext.resume(), before any user gesture, to treat playback as blocked. */
const UNLOCK_TIMEOUT = 1000;

function track(url: string): Track {
  return { url, request: new AbortController(), startFrame: 0, offset: 0 };
}

function stop(t?: Track) {
  if (!t?.node) return;
  t.node.onended = null;
  t.node.stop();
  t.node.disconnect();
  t.node = undefined;
}

function release(t?: Track) {
  stop(t);
  t?.request.abort();
}

export class AlbumAudio extends EventTarget implements MediaClock {
  private ctx?: AudioContext;
  private gain?: GainNode;
  private current?: Track;
  private next?: Track;
  private native?: HTMLAudioElement;
  private playing = false;
  private advancing = false;
  private tick?: number;
  private level = 1;
  private silent = false;

  constructor(
    private nextUrl: () => string | undefined,
    private mediaEvents: readonly string[],
    private sampleRate?: number,
  ) {
    super();
  }

  private emit(name: string) {
    this.dispatchEvent(new Event(name));
  }

  get src() {
    return this.current?.url ?? '';
  }
  set src(url: string) {
    // APlayer selects the successor synchronously in its ended handler. Adopt the
    // node already sounding on the render thread; a manual switch starts at zero.
    const candidate = this.next?.url === url ? this.next : undefined;
    release(this.current);
    if (this.next !== candidate) release(this.next);
    if (!this.advancing) stop(candidate);
    this.next = undefined;
    this.current = candidate ?? (url ? track(url) : undefined);
    this.playing = !!candidate?.node;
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
    return this.native?.duration ?? this.current?.buffer?.duration ?? 0;
  }
  get readyState() {
    return this.native?.readyState ?? (this.current?.buffer ? 4 : 0);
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
    return (
      this.native?.buffered ?? { length: this.current?.buffer ? 1 : 0, end: () => this.duration }
    );
  }
  get currentTime() {
    if (this.native) return this.native.currentTime;
    const t = this.current;
    if (!t) return 0;
    const elapsed =
      t.node && this.ctx
        ? Math.max(0, this.ctx.currentTime - t.startFrame / this.ctx.sampleRate)
        : 0;
    return Math.min(this.duration, t.offset + elapsed);
  }
  set currentTime(time: number) {
    if (this.native) {
      this.native.currentTime = time;
      return;
    }
    const t = this.current;
    if (!t || !Number.isFinite(time)) return;
    this.emit('seeking');
    stop(this.next);
    stop(t);
    const offset = Math.max(0, Math.min(time, this.duration));
    t.offset = t.buffer ? Math.round(offset * t.buffer.sampleRate) / t.buffer.sampleRate : offset;
    if (this.playing && t.buffer) {
      this.schedule(t);
      this.refreshNext();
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

  private decode(t: Track, ctx: AudioContext) {
    t.loading ??= (async () => {
      const signal = AbortSignal.any([t.request.signal, AbortSignal.timeout(20000)]);
      const response = await fetch(t.url, { signal });
      if (!response.ok) throw new Error(`Audio HTTP ${response.status}`);
      const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
      t.request.signal.throwIfAborted();
      t.buffer = buffer;
      return buffer;
    })();
    return t.loading;
  }

  async play() {
    if (this.native) return this.native.play();
    const t = this.current;
    if (!t || this.playing) return;
    this.playing = true;
    this.emit('play');
    if (!t.buffer) this.emit('waiting');
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext({ sampleRate: this.sampleRate });
        this.gain = this.ctx.createGain();
        this.gain.connect(this.ctx.destination);
        this.syncVolume();
      }
      const decoding = this.decode(t, this.ctx);
      // Awaited below. A blocked play leaves the decode running for the next attempt.
      decoding.catch(() => {});
      // Unlock on the user's gesture, before waiting for network or decode.
      await this.unlock(this.ctx, t);
      await decoding;
      if (this.current !== t || !this.playing || t.node || this.native) return;
      this.schedule(t);
      this.didStart();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotAllowedError') throw error;
      if (this.current !== t || !this.playing || this.native) return;
      // Cross-origin media can still be playable by an ordinary audio element.
      const audio = new Audio();
      this.native = audio;
      for (const event of this.mediaEvents) {
        audio.addEventListener(event, () => {
          if (this.native === audio) this.emit(event);
        });
      }
      this.syncVolume();
      audio.src = t.url;
      await audio.play();
    }
  }

  /**
   * Browsers keep resume() pending, rather than rejecting it, while autoplay is blocked.
   * Report that like a media element would, so the player shows the play button again.
   */
  private async unlock(ctx: AudioContext, t: Track) {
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
    if (ctx.state === 'running' || this.current !== t || !this.playing) return;
    this.playing = false;
    this.emit('pause');
    throw new DOMException('Playback requires a user gesture.', 'NotAllowedError');
  }

  pause() {
    if (this.native) this.native.pause();
    if (!this.playing) return;
    this.playing = false;
    const t = this.current;
    if (t) t.offset = this.currentTime;
    stop(t);
    stop(this.next);
    this.stopTick();
    this.emit('pause');
  }

  private schedule(t: Track, boundary?: number) {
    const ctx = this.ctx;
    if (!ctx || !this.gain || !t.buffer) throw new Error('Cannot schedule before audio is decoded');
    const node = ctx.createBufferSource();
    node.buffer = t.buffer;
    node.connect(this.gain);
    t.node = node;
    node.onended = () => {
      if (this.current !== t || t.node !== node) return;
      this.advancing = true;
      try {
        this.emit('ended');
      } finally {
        this.advancing = false;
      }
    };
    // Assigning a large buffer can take time. Read the render clock afterwards.
    const now = ctx.currentTime * ctx.sampleRate;
    if (boundary !== undefined && boundary <= now) {
      node.disconnect();
      t.node = undefined;
      return;
    }
    const lead = Math.ceil(Math.max(0.05, ctx.baseLatency || 0) * ctx.sampleRate);
    t.startFrame = boundary ?? Math.ceil(now) + lead;
    node.start(t.startFrame / ctx.sampleRate, t.offset);
  }

  refreshNext() {
    const t = this.current;
    const ctx = this.ctx;
    const url = this.nextUrl();
    if (this.next?.url !== url) {
      release(this.next);
      this.next = undefined;
    }
    if (!url || !ctx || !t?.node || !t.buffer || this.next?.node) return;
    this.next ??= track(url);
    const next = this.next;
    const length = t.buffer.length;
    // A single-track loop can share immutable PCM.
    if (url === t.url) {
      next.buffer = t.buffer;
      next.loading = t.loading;
    }
    void this.decode(next, ctx)
      .then(() => {
        if (this.current !== t || !t.node || this.next !== next || next.node) return;
        const boundary = t.startFrame + length - Math.round(t.offset * ctx.sampleRate);
        // A late buffer is retained for APlayer's normal end-to-start transition.
        this.schedule(next, boundary);
      })
      .catch(() => {
        /* The selected track can try native playback at the boundary. */
      });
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
    if (this.ctx) void this.ctx.close().catch(() => {});
  }
}
