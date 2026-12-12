import type { Options, PlayerOptions, Track, NormalizedTrack } from '../types';

export function normalizeTracks(input: Track | readonly Track[] = []): NormalizedTrack[] {
  const tracks: readonly Track[] = 'url' in input ? [input] : input;
  return tracks.map((track) => ({
    ...track,
    name: track.name || track.title || 'Audio name',
    artist: track.artist || track.author || 'Audio artist',
    cover: track.cover || track.pic,
    type: track.type || 'normal',
  }));
}

export default function handleOptions(input: Options = {}): PlayerOptions {
  const container =
    input.container ?? input.element ?? document.querySelector<HTMLElement>('.aplayer');
  if (!container) throw new TypeError('APlayer requires a container element.');
  // Component wrappers often forward unset props as undefined; those must not replace defaults.
  const provided: Options = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
  const options: PlayerOptions = {
    mini: input.narrow || input.fixed || false,
    fixed: false,
    autoplay: false,
    playOnSkip: false,
    gapless: false,
    mediaSession: true,
    mutex: true,
    lrcType: input.showlrc || input.lrc || 0,
    preload: 'auto',
    theme: '#b7daff',
    loop: 'all',
    order: 'list',
    volume: 0.7,
    listFolded: Boolean(input.fixed),
    listMaxHeight: input.listmaxheight || '250px',
    storageName: 'aplayer-setting',
    ...provided,
    container,
    audio: normalizeTracks(input.audio ?? input.music),
  };
  // Keep an explicit `loop: 'one'` even for a 0–1 track list: playlists are often filled
  // later with `list.add()`, and one/all behave the same while a single track remains.
  return options;
}
