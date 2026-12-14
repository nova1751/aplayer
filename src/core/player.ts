import type * as API from '../types';
import {
  cancelPendingMediaSessionSeek,
  commitPendingMediaSessionSeek,
  connectMediaSession,
  endMediaSessionSwitch,
  syncMediaSessionClock,
} from './media-session';
import { AlbumAudio } from './album-audio';

import utils from './utils';
import Icons from './icons';
import handleOption from './options';
import Template from './template';
import Bar from './bar';
import Storage from './storage';
import Lrc from './lrc';
import Controller from './controller';
import Events from './events';
import List from './list';

const instances = new Set<APlayer>();
const playerClasses = [
  'aplayer',
  'aplayer-withlrc',
  'aplayer-withlist',
  'aplayer-mobile',
  'aplayer-arrow',
  'aplayer-compact-controls',
  'aplayer-fixed',
  'aplayer-narrow',
  'aplayer-loading',
];

interface HlsInstance {
  loadSource(url: string): void;
  attachMedia(audio: HTMLAudioElement): void;
  destroy(): void;
  on?(event: string, listener: (event: string, data?: { fatal?: boolean }) => void): void;
}
interface HlsConstructor {
  new (): HlsInstance;
  isSupported(): boolean;
  Events?: { ERROR?: string };
}

class APlayer {
  readonly options: API.PlayerOptions;
  readonly container: HTMLElement;
  readonly template: Template;
  readonly events: Events;
  readonly list: List;
  readonly bar: Bar;
  readonly controller: Controller;
  readonly storage: Storage;
  readonly lrc?: Lrc;
  readonly nativeAudio = document.createElement('audio');
  audio: API.MediaClock = this.nativeAudio;
  albumAudio?: AlbumAudio;
  hls: HlsInstance | null = null;
  paused = true;
  destroyed = false;
  disableTimeupdate = false;
  mode: 'normal' | 'mini' = 'normal';
  randomOrder: number[];
  get arrow(): boolean {
    return this.container.offsetWidth <= 300;
  }
  private readonly layoutObserver: ResizeObserver;
  private readonly originalClasses: Set<string>;
  private readonly mediaListeners = new AbortController();
  private playRevision = 0;
  private seekRevision = 0;
  private seekingCount = 0;
  /** Playback stopped because the source failed, so the next track should start by itself. */
  private resumeOnSwitch = false;
  /** The last media `pause` event was emitted by a native element reaching EOF. */
  private endedPause = false;
  private customRequest: AbortController | null = null;
  private customReady: Promise<void> | null = null;
  private noticeTime?: number;
  /** The current source failed to load. A media element does not retry it on play(). */
  private sourceFailed = false;
  private skipTimer?: number;

  constructor(options: API.Options = {}) {
    this.options = handleOption(options);
    this.container = this.options.container;
    this.originalClasses = new Set(this.container.classList);

    this.randomOrder = utils.randomOrder(this.options.audio.length);

    this.container.classList.add('aplayer');
    if (this.options.lrcType && !this.options.fixed) {
      this.container.classList.add('aplayer-withlrc');
    }
    if (this.options.audio.length > 1) {
      this.container.classList.add('aplayer-withlist');
    }
    const coarseTouchQuery = window.matchMedia?.('(hover: none) and (pointer: coarse)');
    const syncMobileClass = () => {
      const coarse = coarseTouchQuery ? coarseTouchQuery.matches : utils.isMobile;
      this.container.classList.toggle('aplayer-mobile', coarse);
    };
    syncMobileClass();
    coarseTouchQuery?.addEventListener('change', syncMobileClass, {
      signal: this.mediaListeners.signal,
    });

    // save lrc
    if (this.options.lrcType === 2 || this.options.lrcType === true) {
      const lrcEle = this.container.getElementsByClassName('aplayer-lrc-content');
      for (let i = 0; i < lrcEle.length; i++) {
        if (this.options.audio[i]) {
          this.options.audio[i].lrc = lrcEle[i].textContent;
        }
      }
    }

    this.template = new Template(this.container, this.options);

    if (this.options.fixed) {
      this.container.classList.add('aplayer-fixed');
    }
    if (this.options.mini) {
      this.setMode('mini');
    }
    // Observe the embed itself: a sidebar or a previously hidden tab can change
    // its width without resizing the window. Keep the legacy skin classes live.
    this.layoutObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.borderBoxSize[0]?.inlineSize ?? entry.contentRect.width;
        if (entry.target === this.container) {
          this.container.classList.toggle('aplayer-arrow', width <= 300);
          this.container.classList.toggle('aplayer-compact-controls', width <= 360);
        } else {
          this.template.time.classList.toggle('aplayer-time-narrow', width < 200);
        }
      }
    });
    this.layoutObserver.observe(this.container, { box: 'border-box' });
    this.layoutObserver.observe(this.template.info, { box: 'border-box' });

    if (this.options.lrcType) {
      this.lrc = new Lrc({
        container: this.template.lrc,
        async: this.options.lrcType === 3,
        player: this,
      });
    }
    this.events = new Events();
    this.storage = new Storage(this);
    this.bar = new Bar(this.template);
    this.controller = new Controller(this);
    this.list = new List(this);

    this.initAudio();
    connectMediaSession(this);
    this.bindEvents();
    if (this.options.order === 'random') {
      this.list.switch(this.randomOrder[0]);
    } else {
      this.list.switch(0);
    }

    // autoplay
    instances.add(this);
    if (this.options.autoplay) {
      this.play();
    }
  }

  private initAudio() {
    this.nativeAudio.preload = this.options.preload;
    if (this.options.gapless && window.AudioContext) {
      const gapless = typeof this.options.gapless === 'object' ? this.options.gapless : undefined;
      this.albumAudio = new AlbumAudio(
        () => this.nextAlbumUrl(),
        this.events.audioEvents,
        gapless?.sampleRate,
        this.options.mediaSession,
        gapless?.diskCache,
      );
    }
    for (const media of this.albumAudio
      ? [this.nativeAudio, this.albumAudio]
      : [this.nativeAudio]) {
      for (const name of this.events.audioEvents) {
        media.addEventListener(
          name,
          (event) => {
            if (this.audio === media && !this.destroyed) this.events.trigger(name, event);
          },
          { signal: this.mediaListeners.signal },
        );
      }
    }

    this.volume(this.storage.get('volume'), true);

    // Sync volume changes made in other browser tabs sharing the same storageName.
    window.addEventListener(
      'storage',
      (event) => {
        if (this.destroyed || event.key !== this.options.storageName || !event.newValue) return;
        try {
          const parsed = JSON.parse(event.newValue) as { volume?: unknown } | null;
          if (parsed && typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)) {
            this.applySyncedVolume(Math.min(1, Math.max(0, parsed.volume)), false);
          }
        } catch {
          // Ignore malformed external writes.
        }
      },
      { signal: this.mediaListeners.signal },
    );
  }

  private bindEvents() {
    this.on('play', () => {
      this.endedPause = false;
      if (this.paused) {
        this.setUIPlaying();
      }
    });

    const syncProgressUI = () => {
      if (this.disableTimeupdate || this.audio.seeking) return;
      const time = this.audio.currentTime;
      const duration = this.duration;
      this.bar.set('played', duration > 0 ? time / duration : 0, 'width');
      this.template.updateSeekPosition(time, duration);
      this.lrc?.update();
      const formatted = utils.secondToTime(time);
      if (this.template.ptime.innerHTML !== formatted) {
        this.template.ptime.innerHTML = formatted;
      }
    };

    this.on('pause', () => {
      this.endedPause = this.audio.ended;
      if (!this.paused) {
        this.setUIPaused();
      }
      syncProgressUI();
    });

    this.on('seeking', () => {
      this.seekingCount++;
    });

    this.on('waiting', () => this.container.classList.toggle('aplayer-loading', !this.paused));
    for (const event of ['playing', 'emptied', 'error'] as const) {
      this.on(event, () => this.container.classList.remove('aplayer-loading'));
    }

    this.on('timeupdate', syncProgressUI);
    this.on('seeked', syncProgressUI);

    // show audio time: the metadata has loaded or changed
    this.on('durationchange', () => {
      this.template.dtime.textContent = utils.secondToTime(this.duration);
      syncProgressUI();
    });

    // show audio loaded bar: render every buffered TimeRanges segment so sparse Range seeks
    // immediately show cached regions instead of staying stuck on the prefix from 0.
    const syncLoadedBar = () => {
      const buffered = this.audio.buffered;
      const duration = this.duration;
      if (!buffered || buffered.length === 0 || !(duration > 0)) {
        this.bar.setLoadedRanges([]);
        return;
      }
      const ranges: Array<readonly [number, number]> = [];
      for (let i = 0; i < buffered.length; i++) {
        const start = buffered.start ? buffered.start(i) : 0;
        const end = buffered.end(i);
        // Allow small container lead-in tolerance up to 0.5 s on the first segment so it sits flush at 0.
        const s = i === 0 && start <= 0.5 ? 0 : start;
        if (end > s) ranges.push([s / duration, end / duration]);
      }
      this.bar.setLoadedRanges(ranges);
    };
    this.on('progress', syncLoadedBar);
    this.on('emptied', syncLoadedBar);
    this.on('durationchange', syncLoadedBar);

    // audio download error: an error occurs
    let failures = 0;
    for (const event of ['playing', 'listclear'] as const)
      this.on(event, () => {
        failures = 0;
      });
    this.on('error', () => {
      this.sourceFailed = true;
      this.cancelSkip();
      // Stop after a full round of failures, or at the end of a playlist that does not loop.
      if (++failures < this.list.audios.length && !this.isLastInOrder()) {
        this.notice('An audio error has occurred, player will skip forward in 2 seconds.');
        this.skipTimer = window.setTimeout(() => {
          this.skipTimer = undefined;
          this.list.switch(this.nextIndex());
        }, 2000);
      } else {
        failures = 0;
        this.pause();
        if (this.list.audios.length) this.notice('An audio error has occurred.');
      }
    });
    for (const event of ['destroy', 'listswitch', 'listclear'] as const)
      this.on(event, () => this.cancelSkip());

    this.on('ended', () => {
      if (!this.list.audios.length) return;
      const successor = this.successorIndex();
      if (successor === null) {
        this.pause();
        this.list.switch(this.nextIndex());
      } else {
        const shouldPlay = !this.paused || this.endedPause;
        this.endedPause = false;
        if (shouldPlay && this.paused) this.resumeOnSwitch = true;
        this.list.switch(successor);
      }
    });
  }

  private cancelSkip() {
    clearTimeout(this.skipTimer);
    this.skipTimer = undefined;
  }

  /** Whether the current track is the last one of a playlist that does not loop. */
  private isLastInOrder() {
    const { index, audios } = this.list;
    if (this.options.loop !== 'none' || !audios.length) return false;
    const last =
      this.options.order === 'list'
        ? audios.length - 1
        : this.randomOrder[this.randomOrder.length - 1];
    return index === last;
  }

  // Audio preloading and playlist advancement must agree on the next track.
  private successorIndex(): number | null {
    if (!this.list.audios.length) return null;
    if (this.options.loop === 'one') return this.list.index;
    if (this.isLastInOrder()) return null;
    return this.nextIndex();
  }

  private isAlbumFile(track?: API.NormalizedTrack) {
    return (
      track &&
      typeof track.url === 'string' &&
      track.url.length > 0 &&
      (!track.type || track.type === 'normal' || track.type === 'auto') &&
      !/\.m3u8(?:[?#]|$)/i.test(track.url) &&
      !this.options.customAudioType?.[track.type]
    );
  }

  private nextAlbumUrl(): string | undefined {
    const successor = this.successorIndex();
    if (successor === null) return;
    const track = this.list.audios[successor];
    if (this.isAlbumFile(track)) return track.url;
  }

  cancelCustomSource() {
    this.customRequest?.abort();
    this.customRequest = null;
    this.customReady = null;
  }

  clearNativeSource() {
    this.nativeAudio.pause();
    if (this.nativeAudio.srcObject) this.nativeAudio.srcObject = null;
    if (this.nativeAudio.hasAttribute('src')) this.nativeAudio.removeAttribute('src');
    this.nativeAudio.load();
  }

  private loadCustom(handler: API.CustomSource, track: API.NormalizedTrack) {
    if (this.nativeAudio.srcObject || this.nativeAudio.hasAttribute('src')) {
      this.clearNativeSource();
    }
    const request = new AbortController();
    this.customRequest = request;
    const fail = (error: unknown) => {
      if (request.signal.aborted) return;
      this.events.trigger('error', new Event('error'));
      console.warn(error);
    };
    try {
      const result = handler(this.nativeAudio, track, this, request.signal);
      if (result && typeof result.then === 'function') {
        const ready = Promise.resolve(result);
        this.customReady = ready;
        ready.then(() => {
          if (!request.signal.aborted) this.customReady = null;
        }, fail);
      }
    } catch (error) {
      fail(error);
    }
  }

  setAudio(audio: API.NormalizedTrack) {
    ++this.playRevision;
    ++this.seekRevision;
    this.sourceFailed = false;
    this.cancelCustomSource();
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    const media = this.albumAudio && this.isAlbumFile(audio) ? this.albumAudio : this.nativeAudio;
    if (media !== this.audio) {
      const previous = this.audio;
      this.audio = media;
      media.volume = previous.volume;
      media.muted = previous.muted;
      previous.pause();
      if (previous === this.nativeAudio) {
        this.clearNativeSource();
      } else {
        previous.src = '';
      }
      this.bar.set('loaded', 0, 'width');
    }
    if (media === this.albumAudio) {
      media.src = audio.url;
      if (!this.paused || this.resumeOnSwitch) this.play();
      return;
    }
    if (this.nativeAudio.srcObject) this.nativeAudio.srcObject = null;

    let type = audio.type;
    const custom = this.options.customAudioType?.[type];
    if (custom) {
      if (typeof custom !== 'function') return this.rejectSource(`Illegal customType: ${type}`);
      this.loadCustom(custom, audio);
    } else {
      if (!type || type === 'auto' || (type === 'normal' && /\.m3u8(?:[?#]|$)/i.test(audio.url))) {
        if (/m3u8(#|\?|$)/i.exec(audio.url)) {
          type = 'hls';
        } else {
          type = 'normal';
        }
      }
      if (type === 'hls') {
        const Hls = (window as Window & { Hls?: HlsConstructor }).Hls;
        if (Hls?.isSupported()) {
          const hls = new Hls();
          this.hls = hls;
          // hls.js reports network and decoding failures through its own events.
          hls.on?.(Hls.Events?.ERROR ?? 'hlsError', (_, data) => {
            if (data?.fatal && this.hls === hls) this.rejectSource('HLS playback failed.');
          });
          hls.loadSource(audio.url);
          hls.attachMedia(this.nativeAudio);
        } else if (
          this.nativeAudio.canPlayType('application/x-mpegURL') ||
          this.nativeAudio.canPlayType('application/vnd.apple.mpegURL')
        ) {
          this.audio.src = audio.url;
        } else {
          return this.rejectSource('HLS is not supported.');
        }
      } else if (type === 'normal') {
        this.audio.src = audio.url;
      } else {
        return this.rejectSource(`No handler for audio type: ${type}`);
      }
    }
    this.seek(0);

    if (!this.paused || this.resumeOnSwitch) this.play();
  }

  /**
   * Report a source this browser cannot load. Nothing from the previous track may keep
   * playing, and the error handler decides whether to skip ahead or stop.
   */
  private rejectSource(reason: string) {
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    if (this.nativeAudio.srcObject || this.nativeAudio.hasAttribute('src')) {
      this.clearNativeSource();
    }
    this.seek(0);
    const resume = !this.paused || this.resumeOnSwitch;
    ++this.playRevision;
    this.setUIPaused();
    this.resumeOnSwitch = resume;
    console.warn(reason);
    this.events.trigger('error', new Event('error'));
  }

  theme(
    color = this.list.audios[this.list.index]?.theme || this.options.theme,
    index = this.list.index,
    isReset = true,
  ) {
    if (isReset && this.list.audios[index]) {
      this.list.audios[index].theme = color;
    }
    const marker = this.template.listCurs[index];
    if (marker) marker.style.backgroundColor = color;
    if (index === this.list.index) {
      this.template.pic.style.backgroundColor = color;
      this.template.played.style.background = color;
      this.template.thumb.style.background = color;
      this.template.volume.style.background = color;
    }
  }

  seek(time: number) {
    if (!Number.isFinite(time)) return;
    const cancelledPreview = cancelPendingMediaSessionSeek(this);
    const rev = ++this.seekRevision;
    const beforeSeeking = this.seekingCount;
    const albumAudio = this.audio === this.albumAudio ? this.albumAudio : undefined;
    const beforeAlbumSeekGen = albumAudio?.seekGeneration;
    const track = this.currentTrack;
    let settled = false;
    const offSeeked = cancelledPreview
      ? this.on('seeked', () => {
          settled = true;
        })
      : undefined;
    time = Math.max(time, 0);
    if (this.duration > 0) time = Math.min(time, this.duration);
    try {
      this.audio.currentTime = time;
    } finally {
      offSeeked?.();
    }
    if (
      cancelledPreview &&
      !settled &&
      !this.audio.seeking &&
      !this.destroyed &&
      this.currentTrack === track
    ) {
      syncMediaSessionClock(this);
    }
    if (
      this.seekRevision !== rev ||
      this.seekingCount > beforeSeeking + 1 ||
      (albumAudio &&
        beforeAlbumSeekGen !== undefined &&
        albumAudio.seekGeneration !== beforeAlbumSeekGen + 1) ||
      this.currentTrack !== track
    ) {
      return;
    }
    const shown = Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : time;
    this.template.updateSeekPosition(shown, this.duration);
    this.bar.set('played', this.duration > 0 ? shown / this.duration : 0, 'width');
    this.template.ptime.innerHTML = utils.secondToTime(shown);
  }

  get currentTrack(): API.NormalizedTrack | null {
    return this.list.audios[this.list.index] ?? null;
  }

  get nextTrack(): API.NormalizedTrack | null {
    const successor = this.successorIndex();
    return successor === null ? null : (this.list.audios[successor] ?? null);
  }

  /** The track `skipBack()` would select, used to pre-pin its system media artwork. */
  get previousTrack(): API.NormalizedTrack | null {
    if (this.list.audios.length < 2) return null;
    return this.list.audios[this.prevIndex()] ?? null;
  }

  get duration() {
    return Number.isNaN(this.audio.duration) ? 0 : this.audio.duration;
  }

  private setUIPlaying() {
    if (this.paused) {
      this.paused = false;
      this.template.setPlaybackButton(true);
    }

    if (this.options.mutex) {
      for (const player of instances) {
        if (player !== this) player.pause();
      }
    }
  }

  play() {
    if (this.destroyed || !this.list.audios.length) return;
    if (this.sourceFailed) {
      this.setUIPlaying();
      // Either start the track a pending skip lands on, or load the failed source again.
      if (this.skipTimer === undefined && this.currentTrack) this.setAudio(this.currentTrack);
      else this.resumeOnSwitch = true;
      return;
    }
    const revision = ++this.playRevision;
    this.resumeOnSwitch = false;
    this.setUIPlaying();
    const failed = (error: unknown) => {
      if (this.playRevision !== revision) return;
      this.setUIPaused();
      const name = error instanceof DOMException ? error.name : '';
      // A blocked or interrupted request is not a broken source and must not restart by itself.
      this.resumeOnSwitch = name !== 'NotAllowedError' && name !== 'AbortError';
      if (name !== 'AbortError') console.warn(error);
    };
    try {
      if (this.customReady) {
        this.customReady
          .then(() => {
            if (this.playRevision === revision) return this.audio.play();
          })
          .catch(failed);
      } else {
        this.audio.play()?.catch(failed);
      }
    } catch (error) {
      failed(error);
    }
  }

  private setUIPaused() {
    if (!this.paused) {
      this.paused = true;

      this.template.setPlaybackButton(false);
    }

    this.container.classList.remove('aplayer-loading');
    endMediaSessionSwitch(this);
  }

  pause() {
    ++this.playRevision;
    this.resumeOnSwitch = false;
    this.setUIPaused();
    this.audio.pause();
    commitPendingMediaSessionSeek(this);
    this.endedPause = false;
  }

  switchVolumeIcon() {
    this.template.volumeButton.setAttribute('aria-pressed', String(this.audio.muted));
    if (this.volume() >= 0.95) {
      this.template.volumeButton.innerHTML = Icons.volumeUp;
    } else if (this.volume() > 0) {
      this.template.volumeButton.innerHTML = Icons.volumeDown;
    } else {
      this.template.volumeButton.innerHTML = Icons.volumeOff;
    }
  }

  /** Apply a volume/mute change synchronized from a sibling player or tab sharing storageName. */
  private applySyncedVolume(percentage: number, muted: boolean) {
    if (this.destroyed) return;
    this.storage.sync('volume', percentage);
    this.audio.volume = percentage;
    this.audio.muted = muted;
    this.bar.set('volume', muted ? 0 : percentage, 'height');
    this.switchVolumeIcon();
  }

  /** Toggle mute and mirror the mute state to live sibling players sharing storageName. */
  toggleMute() {
    const nextMuted = !this.audio.muted;
    this.audio.muted = nextMuted;
    this.switchVolumeIcon();
    this.bar.set('volume', nextMuted ? 0 : this.volume(), 'height');
    for (const other of instances) {
      if (other !== this && other.options.storageName === this.options.storageName) {
        other.applySyncedVolume(other.audio.volume, nextMuted);
      }
    }
  }

  /**
   * Set volume
   */
  volume(value?: number, nostorage = false): number {
    let percentage = Number.parseFloat(String(value));
    if (!Number.isNaN(percentage)) {
      percentage = Math.max(percentage, 0);
      percentage = Math.min(percentage, 1);
      this.bar.set('volume', percentage, 'height');
      if (!nostorage) {
        this.storage.set('volume', percentage);
      }

      this.audio.volume = percentage;
      if (this.audio.muted) {
        this.audio.muted = false;
      }

      this.switchVolumeIcon();

      if (!nostorage) {
        for (const other of instances) {
          if (other !== this && other.options.storageName === this.options.storageName) {
            other.applySyncedVolume(percentage, false);
          }
        }
      }
    }

    return this.audio.muted ? 0 : this.audio.volume;
  }

  /**
   * bind events
   */
  on<K extends keyof API.PlayerEvents>(name: K, callback: (value: API.PlayerEvents[K]) => void) {
    return this.events.on(name, callback);
  }

  /**
   * toggle between play and pause
   */
  toggle() {
    if (this.template.button.classList.contains('aplayer-play')) {
      this.play();
    } else if (this.template.button.classList.contains('aplayer-pause')) {
      this.pause();
    }
  }

  // abandoned
  switchAudio(index: number) {
    this.list.switch(index);
  }

  // abandoned
  addAudio(audios: API.Track | readonly API.Track[]) {
    this.list.add(audios);
  }

  // abandoned
  removeAudio(index: number) {
    this.list.remove(index);
  }

  /**
   * destroy this player
   */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    instances.delete(this);
    this.layoutObserver.disconnect();
    this.mediaListeners.abort();
    this.cancelCustomSource();
    this.lrc?.clear();
    this.pause();
    this.container.innerHTML = '';
    this.hls?.destroy();
    this.albumAudio?.destroy();
    this.clearNativeSource();
    clearTimeout(this.noticeTime);
    this.controller.destroy();
    for (const name of playerClasses)
      this.container.classList.toggle(name, this.originalClasses.has(name));
    this.events.trigger('destroy');
    this.events.clear();
  }

  setMode(mode: 'normal' | 'mini' = 'normal') {
    this.mode = mode;
    this.template.miniSwitcher
      .querySelector('button')
      ?.setAttribute('aria-expanded', String(mode === 'normal'));
    if (mode === 'mini') {
      this.container.classList.add('aplayer-narrow');
    } else if (mode === 'normal') {
      this.container.classList.remove('aplayer-narrow');
    }
    // Collapsed controls keep their layout for the animation, so remove them from focus too.
    this.template.info.inert = mode === 'mini';
  }

  notice(text: string, time = 2000, opacity = 0.8) {
    this.template.notice.textContent = text;
    this.template.notice.style.opacity = String(opacity);
    if (this.noticeTime) {
      clearTimeout(this.noticeTime);
    }
    this.events.trigger('noticeshow', {
      text: text,
    });
    if (time) {
      this.noticeTime = window.setTimeout(() => {
        this.template.notice.style.opacity = '0';
        this.events.trigger('noticehide');
      }, time);
    }
  }

  prevIndex(): number {
    if (this.list.audios.length > 1) {
      if (this.options.order === 'list') {
        return this.list.index - 1 < 0 ? this.list.audios.length - 1 : this.list.index - 1;
      } else {
        const index = this.randomOrder.indexOf(this.list.index);
        if (index === 0) {
          return this.randomOrder[this.randomOrder.length - 1];
        } else {
          return this.randomOrder[index - 1];
        }
      }
    } else {
      return 0;
    }
  }

  nextIndex(): number {
    if (this.list.audios.length > 1) {
      if (this.options.order === 'list') {
        return (this.list.index + 1) % this.list.audios.length;
      } else {
        const index = this.randomOrder.indexOf(this.list.index);
        if (index === this.randomOrder.length - 1) {
          return this.randomOrder[0];
        } else {
          return this.randomOrder[index + 1];
        }
      }
    } else {
      return 0;
    }
  }

  skipBack() {
    if (!this.list.audios.length) return;
    if (this.options.playOnSkip && this.paused) this.resumeOnSwitch = true;
    this.list.switch(this.prevIndex());
  }

  skipForward() {
    if (!this.list.audios.length) return;
    if (this.options.playOnSkip && this.paused) this.resumeOnSwitch = true;
    this.list.switch(this.nextIndex());
  }

  static get version() {
    /* global APLAYER_VERSION */
    return APLAYER_VERSION;
  }
}

// Preserve existing type names for consumers using APlayer.Options or APlayer.Track.
declare namespace APlayer {
  export type Options = API.Options;
  export type Track = API.Track;
  export type Events = API.PlayerEvents;
  export type MediaClock = API.MediaClock;
  export type MediaEvent = API.MediaEvent;
}

export default APlayer;
