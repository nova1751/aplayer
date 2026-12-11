import type APlayer from './player';
import type { NormalizedTrack } from '../types';

// Browsers expose one MediaSession per document, even if it contains several players.
let owner: APlayer | undefined;
let publishedTrack: NormalizedTrack | null = null;
const playing = new Set<APlayer>();

/** Delay before committing a trailing `fastSeek` scrub when a platform omits the final release event. */
const FAST_SEEK_COMMIT_MS = 180;
let pendingFastSeek:
  | { player: APlayer; track: NormalizedTrack | null; time: number; timer: number }
  | undefined;

export function cancelPendingMediaSessionSeek(player: APlayer) {
  if (pendingFastSeek?.player === player) clearPendingFastSeek();
}

function clearPendingFastSeek() {
  if (!pendingFastSeek) return;
  clearTimeout(pendingFastSeek.timer);
  pendingFastSeek = undefined;
}

// Safari makes a Web Audio context eligible for Now Playing in the playback category.
type AudioSession = { type: string };
let changedCategory: AudioSession | undefined;

// Chromium downloads the artwork again each time the page turns audible after a silence,
// such as every rebuffer on a slow link, and that download competes with the audio stream.
// A blob: copy of the cover is fetched once per track and published instead of the URL;
// the URL itself is only published when no copy can be made (e.g. the host lacks CORS).
let pinned: { controller: AbortController; url?: string } | undefined;

function releaseArtwork() {
  if (!pinned) return;
  pinned.controller.abort();
  if (pinned.url) URL.revokeObjectURL(pinned.url);
  pinned = undefined;
}

function pinArtwork(
  session: MediaSession,
  track: NormalizedTrack,
  info: MediaMetadataInit,
  src: string,
) {
  const entry: NonNullable<typeof pinned> = { controller: new AbortController() };
  pinned = entry;
  const publish = (image: MediaImage) => {
    if (pinned === entry && publishedTrack === track) {
      session.metadata = new MediaMetadata({ ...info, artwork: [image] });
    }
  };
  fetch(src, { signal: entry.controller.signal, priority: 'low' })
    .then((response) => {
      if (!response.ok) throw new Error(`Artwork HTTP ${response.status}`);
      return response.blob();
    })
    .then((blob) => {
      if (pinned !== entry) return;
      entry.url = URL.createObjectURL(blob);
      publish(
        blob.type.startsWith('image/') ? { src: entry.url, type: blob.type } : { src: entry.url },
      );
    })
    .catch(() => publish({ src }));
}

function updateMetadata(session: MediaSession, track: NormalizedTrack) {
  if (publishedTrack === track || typeof MediaMetadata === 'undefined') return;
  releaseArtwork();
  const info: MediaMetadataInit = { title: track.name, artist: track.artist, album: track.album };
  let src: string | undefined;
  try {
    if (track.cover) src = new URL(track.cover, document.baseURI).href;
  } catch {
    // A malformed artwork URL should not hide the track title.
  }
  const pin = !!src && /^https?:/i.test(src) && typeof URL.createObjectURL === 'function';
  if (src && !pin) info.artwork = [{ src }];
  session.metadata = new MediaMetadata(info);
  publishedTrack = track;
  if (src && pin) pinArtwork(session, track, info, src);
}

function syncClock(player: APlayer, overridePosition?: number) {
  if (owner !== player) return;
  const { mediaSession: session } = navigator;
  const { duration, currentTime, playbackRate, seeking } = player.audio;
  const position =
    overridePosition ??
    (pendingFastSeek &&
    pendingFastSeek.player === player &&
    pendingFastSeek.track === player.currentTrack
      ? pendingFastSeek.time
      : currentTime);
  session.playbackState = playing.has(player) && !seeking ? 'playing' : 'paused';
  if (
    Number.isFinite(duration) &&
    duration > 0 &&
    Number.isFinite(position) &&
    Number.isFinite(playbackRate) &&
    playbackRate !== 0
  ) {
    session.setPositionState?.({
      duration,
      position: Math.max(0, Math.min(position, duration)),
      playbackRate,
    });
  } else {
    session.setPositionState?.();
  }
}

function seek(player: APlayer, seconds: number | undefined, fastSeek = false) {
  if (
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(player.duration) ||
    player.duration <= 0
  ) {
    return;
  }
  const clamped = Math.max(0, Math.min(seconds, player.duration));
  clearPendingFastSeek();
  if (fastSeek) {
    // OS scrubbers emit high-frequency `fastSeek: true` events while dragging;
    // keep the system thumb responsive without storming decoder/network seeks.
    const track = player.currentTrack;
    const timer = window.setTimeout(() => {
      const entry = pendingFastSeek;
      pendingFastSeek = undefined;
      if (
        entry &&
        owner === entry.player &&
        !entry.player.destroyed &&
        entry.player.currentTrack === entry.track
      ) {
        entry.player.seek(entry.time);
      }
    }, FAST_SEEK_COMMIT_MS);
    pendingFastSeek = { player, track, time: clamped, timer };
    syncClock(player, clamped);
    return;
  }
  player.seek(clamped);
}

const actions = {
  play: (p) => p.play(),
  pause: (p) => p.pause(),
  previoustrack: (p) => {
    clearPendingFastSeek();
    p.skipBack();
  },
  nexttrack: (p) => {
    clearPendingFastSeek();
    p.skipForward();
  },
  seekto: (p, e) => seek(p, e.seekTime, !!e.fastSeek),
  seekbackward: (p, e) => seek(p, p.audio.currentTime - (e.seekOffset ?? 10)),
  seekforward: (p, e) => seek(p, p.audio.currentTime + (e.seekOffset ?? 10)),
} satisfies Partial<Record<MediaSessionAction, (p: APlayer, e: MediaSessionActionDetails) => void>>;

function bindActions(session: MediaSession, enabled: boolean) {
  for (const name of Object.keys(actions) as (keyof typeof actions)[]) {
    try {
      session.setActionHandler(
        name,
        enabled
          ? (event) => {
              if (owner) actions[name](owner, event);
            }
          : null,
      );
    } catch {
      // Browsers support different subsets of media actions.
    }
  }
}

function activate(player: APlayer) {
  const track = player.currentTrack;
  if (!track) return;
  if (owner !== player) clearPendingFastSeek();
  if (!owner) {
    bindActions(navigator.mediaSession, true);
    const { audioSession } = navigator as Navigator & { audioSession?: AudioSession };
    if (audioSession?.type === 'auto') {
      try {
        audioSession.type = 'playback';
        changedCategory = audioSession;
      } catch {
        // The page's permissions policy can prevent changing the category.
      }
    }
  }
  owner = player;
  updateMetadata(navigator.mediaSession, track);
  syncClock(player);
}

function relinquish(player: APlayer, clear: boolean) {
  playing.delete(player);
  if (owner !== player) return;
  if (clear) clearPendingFastSeek();
  const previous = [...playing].pop();
  if (previous) return activate(previous);
  if (!clear) return syncClock(player); // Keep the paused player reachable from the play key.

  owner = undefined;
  publishedTrack = null;
  releaseArtwork();
  const session = navigator.mediaSession;
  bindActions(session, false);
  session.playbackState = 'none';
  session.setPositionState?.();
  session.metadata = null;
  if (changedCategory?.type === 'playback') changedCategory.type = 'auto';
  changedCategory = undefined;
}

export function connectMediaSession(player: APlayer) {
  if (!player.options.mediaSession || !navigator.mediaSession) return;
  player.on('playing', () => {
    if (player.destroyed || player.audio.paused || !player.currentTrack) return;
    playing.delete(player);
    playing.add(player);
    activate(player);
  });
  player.on('pause', () => relinquish(player, false));
  player.on('destroy', () => relinquish(player, true));
  player.on('trackchange', ({ track }) => {
    if (pendingFastSeek?.player === player) clearPendingFastSeek();
    if (!track) return relinquish(player, true);
    if (owner === player) {
      updateMetadata(navigator.mediaSession, track);
      syncClock(player);
    }
  });
  for (const event of ['waiting', 'ended', 'emptied', 'error'] as const) {
    player.on(event, () => {
      if (event !== 'waiting' && pendingFastSeek?.player === player) clearPendingFastSeek();
      playing.delete(player);
      syncClock(player);
    });
  }
  for (const event of ['seeking', 'seeked', 'durationchange', 'ratechange'] as const) {
    player.on(event, () => syncClock(player));
  }
}
