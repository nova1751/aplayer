declare class APlayer {
  constructor(options: APlayer.Options);
  static readonly version: string;
  readonly container: HTMLElement;
  readonly audio: APlayer.MediaClock;
  readonly paused: boolean;
  readonly duration: number;
  readonly currentTrack: APlayer.Track | null;
  readonly list: {
    readonly index: number;
    readonly audios: APlayer.Track[];
    switch(index: number): void;
    add(tracks: APlayer.Track | APlayer.Track[]): void;
    remove(index: number): void;
    clear(): void;
    show(): void;
    hide(): void;
    toggle(): void;
  };
  play(): void;
  pause(): void;
  toggle(): void;
  seek(seconds: number): void;
  skipBack(): void;
  skipForward(): void;
  volume(value?: number, skipStorage?: boolean): number;
  theme(color?: string, index?: number, persist?: boolean): void;
  setMode(mode?: 'mini' | 'normal'): void;
  notice(text: string, time?: number, opacity?: number): void;
  on<K extends keyof APlayer.Events>(name: K, callback: (event: APlayer.Events[K]) => void): () => void;
  destroy(): void;
}

declare namespace APlayer {
  interface Track {
    url: string;
    name?: string;
    artist?: string;
    cover?: string;
    theme?: string;
    lrc?: string;
    type?: string;
    title?: string;
    author?: string;
    pic?: string;
  }

  interface Options {
    container?: HTMLElement;
    audio?: Track | Track[];
    gapless?: boolean | { sampleRate: number };
    preload?: 'auto' | 'metadata' | 'none';
    autoplay?: boolean;
    fixed?: boolean;
    mini?: boolean;
    mutex?: boolean;
    loop?: 'all' | 'one' | 'none';
    order?: 'list' | 'random';
    lrcType?: 0 | 1 | 2 | 3 | true;
    volume?: number;
    theme?: string;
    listFolded?: boolean;
    listMaxHeight?: string;
    storageName?: string;
    customAudioType?: Record<string, (audio: HTMLAudioElement, track: Track, player: APlayer, signal: AbortSignal) => void | Promise<void>>;
  }

  /** Interface shared by the native element and the Web Audio transport. */
  interface MediaClock extends EventTarget {
    readonly currentSrc: string;
    readonly duration: number;
    readonly paused: boolean;
    readonly readyState: number;
    readonly ended: boolean;
    readonly seeking: boolean;
    readonly playbackRate: number;
    readonly buffered: { readonly length: number; end(index: number): number };
    src: string;
    currentTime: number;
    volume: number;
    muted: boolean;
    play(): Promise<void>;
    pause(): void;
  }

  type MediaEvent = 'abort' | 'canplay' | 'canplaythrough' | 'durationchange' | 'emptied' |
    'ended' | 'error' | 'loadeddata' | 'loadedmetadata' | 'loadstart' | 'mozaudioavailable' |
    'pause' | 'play' | 'playing' | 'progress' | 'ratechange' | 'seeked' | 'seeking' |
    'stalled' | 'suspend' | 'timeupdate' | 'volumechange' | 'waiting';

  type Events = Record<MediaEvent, Event> &
    Record<'destroy' | 'listshow' | 'listhide' | 'listclear' | 'noticehide' | 'lrcshow' | 'lrchide', void> & {
      listswitch: { index: number };
      trackchange: { index: number; track: Track } | { index: null; track: null };
      listadd: { audios: Track | Track[] };
      listremove: { index: number };
      noticeshow: { text: string };
    };
}

export default APlayer;
