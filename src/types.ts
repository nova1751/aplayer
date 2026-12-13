import type APlayer from './core/player';

export type CustomSource = (
  audio: HTMLAudioElement,
  track: Track,
  player: APlayer,
  signal: AbortSignal,
) => void | Promise<void>;
export type NormalizedTrack = Track & Required<Pick<Track, 'artist' | 'name' | 'type'>>;
export type PlayerOptions = Required<
  Pick<
    Options,
    | 'container'
    | 'fixed'
    | 'mini'
    | 'autoplay'
    | 'playOnSkip'
    | 'mutex'
    | 'gapless'
    | 'mediaSession'
    | 'lrcType'
    | 'preload'
    | 'theme'
    | 'loop'
    | 'order'
    | 'volume'
    | 'listFolded'
    | 'listMaxHeight'
    | 'storageName'
  >
> &
  Pick<Options, 'customAudioType'> & { audio: NormalizedTrack[] };

export interface Track {
  url: string;
  name?: string;
  artist?: string;
  album?: string;
  cover?: string;
  /** Optional duration hint in seconds so MediaSession renders the real scrubber before headers arrive. */
  duration?: number;
  theme?: string;
  lrc?: string;
  type?: string;
  title?: string;
  author?: string;
  pic?: string;
}

export interface DiskCacheOptions {
  /** Maximum total bytes stored across all cached audio chunks in Cache API (default: 512 MiB desktop / 256 MiB mobile). */
  maxBytes?: number;
  /** Minimum file size in bytes eligible for persistent disk caching (default: 20 MiB). Smaller files stay RAM-only. */
  minFileBytes?: number;
  /** Time-to-live in milliseconds before unused chunks expire (default: 14 days). */
  ttlMs?: number;
}

export interface GaplessOptions {
  sampleRate?: number;
  /** Persistent Cache API chunk cache for large/repeated audio (default: true; set false to disable). */
  diskCache?: boolean | DiskCacheOptions;
}

export interface Options {
  container?: HTMLElement;
  /** Legacy option aliases supported since APlayer 1.x. */
  element?: HTMLElement;
  music?: Track | readonly Track[];
  narrow?: boolean;
  showlrc?: Options['lrcType'];
  lrc?: Options['lrcType'];
  listmaxheight?: string;
  audio?: Track | readonly Track[];
  mediaSession?: boolean;
  gapless?: boolean | GaplessOptions;
  preload?: 'auto' | 'metadata' | 'none';
  autoplay?: boolean;
  /** Start playback automatically when skipping tracks while paused (Apple Music / NetEase style). */
  playOnSkip?: boolean;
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
  customAudioType?: Record<string, CustomSource>;
}

/** Interface shared by the native element and the Web Audio transport. */
export interface MediaClock extends EventTarget {
  readonly currentSrc: string;
  readonly duration: number;
  readonly paused: boolean;
  readonly readyState: number;
  readonly ended: boolean;
  readonly seeking: boolean;
  readonly playbackRate: number;
  readonly buffered: {
    readonly length: number;
    start?(index: number): number;
    end(index: number): number;
  };
  src: string;
  currentTime: number;
  volume: number;
  muted: boolean;
  play(): Promise<void>;
  pause(): void;
}

export type MediaEvent =
  | 'abort'
  | 'canplay'
  | 'canplaythrough'
  | 'durationchange'
  | 'emptied'
  | 'ended'
  | 'error'
  | 'loadeddata'
  | 'loadedmetadata'
  | 'loadstart'
  | 'mozaudioavailable'
  | 'pause'
  | 'play'
  | 'playing'
  | 'progress'
  | 'ratechange'
  | 'seeked'
  | 'seeking'
  | 'stalled'
  | 'suspend'
  | 'timeupdate'
  | 'volumechange'
  | 'waiting';

export type PlayerEvents = Record<MediaEvent, Event> &
  Record<
    'destroy' | 'listshow' | 'listhide' | 'listclear' | 'noticehide' | 'lrcshow' | 'lrchide',
    void
  > & {
    listswitch: { index: number };
    trackchange: { index: number; track: NormalizedTrack } | { index: null; track: null };
    listadd: { audios: Track | readonly Track[] };
    listremove: { index: number };
    noticeshow: { text: string };
  };
