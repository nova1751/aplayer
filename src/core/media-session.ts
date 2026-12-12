import type APlayer from './player';
import type { NormalizedTrack } from '../types';

// Browsers expose one MediaSession per document, even if it contains several players.
let owner: APlayer | undefined;
let publishedTrack: NormalizedTrack | null = null;
const playing = new Set<APlayer>();
/** Tracks players whose `playing` activation was deferred across a synchronous gapless handoff. */
const deferredPlaying = new Set<APlayer>();

/** Delay before committing a trailing `fastSeek` scrub when a platform omits the final release event. */
const FAST_SEEK_COMMIT_MS = 180;
/** Window for merging duplicate identical `seekto` actions emitted back-to-back by macOS Control Center. */
const DUPLICATE_SEEK_WINDOW_MS = 80;
/** Tolerance in seconds for treating two seek targets as identical. */
const SEEK_TOLERANCE = 0.02;
/** Window for deduplicating a release `fastSeek: false` that matches a recent `fastSeek` timer commit. */
const TIMER_COMMIT_DEDUP_MS = 2500;
/** Max playback drift in seconds from a timer-committed target for a trailing release to be deduplicated. */
const TIMER_COMMIT_POSITION_TOLERANCE = 0.35;
let pendingFastSeek:
  | { player: APlayer; track: NormalizedTrack | null; time: number; timer: number }
  | undefined;
/** Preserves the committed fastSeek target synchronously across `player.seek()` so `seeking` never bounces to the old time. */
let committingFastSeek:
  | { player: APlayer; track: NormalizedTrack | null; time: number }
  | undefined;
let lastSeek:
  | { player: APlayer; track: NormalizedTrack | null; time: number; fastSeek: boolean; at: number }
  | undefined;
let lastTimerCommit:
  | { player: APlayer; track: NormalizedTrack | null; time: number; at: number }
  | undefined;

function clearSeekHistory(player: APlayer) {
  if (lastSeek?.player === player) lastSeek = undefined;
  if (lastTimerCommit?.player === player) lastTimerCommit = undefined;
}

export function cancelPendingMediaSessionSeek(player: APlayer, resync = false): boolean {
  if (committingFastSeek?.player !== player) clearSeekHistory(player);
  if (pendingFastSeek?.player === player) {
    clearPendingFastSeek();
    if (resync && !isGaplessHandoff(player)) syncClock(player);
    return true;
  }
  return false;
}

export function syncMediaSessionClock(player: APlayer) {
  if (!isGaplessHandoff(player)) syncClock(player);
}

export function refreshMediaSessionNextArtwork(player: APlayer) {
  prepinNextArtwork(player);
}

export function commitPendingMediaSessionSeek(player: APlayer) {
  if (pendingFastSeek?.player !== player) return;
  if (player.audio.ended) {
    clearPendingFastSeek();
    return;
  }
  const entry = pendingFastSeek;
  clearPendingFastSeek();
  commitSeekTarget(entry.player, entry.track, entry.time);
}

function clearPendingFastSeek() {
  if (!pendingFastSeek) return;
  clearTimeout(pendingFastSeek.timer);
  pendingFastSeek = undefined;
}

function commitSeekTarget(
  player: APlayer,
  track: NormalizedTrack | null,
  time: number,
  fromTimer = false,
): boolean {
  if (player.destroyed || player.currentTrack !== track) return false;
  let settled = false;
  const offSeeked = player.on('seeked', () => {
    settled = true;
  });
  committingFastSeek = { player, track, time };
  try {
    player.seek(time);
  } finally {
    offSeeked();
    if (committingFastSeek?.player === player) committingFastSeek = undefined;
  }
  const accepted =
    (settled || player.audio.seeking) && !player.destroyed && player.currentTrack === track;
  if (fromTimer && accepted) {
    const landed = player.audio.currentTime;
    const redirected =
      settled && Number.isFinite(landed) && Math.abs(landed - time) >= SEEK_TOLERANCE;
    if (!redirected) {
      lastTimerCommit = { player, track, time, at: performance.now() };
    }
  }
  // If the seek was rejected synchronously (no `seeked` and not asynchronously `seeking`),
  // resync OS clock to the actual playback position instead of leaving the preview stuck.
  if (!settled && !player.audio.seeking && !player.destroyed && player.currentTrack === track) {
    syncClock(player);
  }
  return accepted;
}

function isGaplessHandoff(player: APlayer) {
  return player.audio === player.albumAudio && player.albumAudio.isGaplessTransition;
}

// Safari makes a Web Audio context eligible for Now Playing in the playback category.
type AudioSession = { type: string };
let changedCategory: AudioSession | undefined;

// Chromium downloads the artwork again each time the page turns audible after a silence,
// such as every rebuffer on a slow link, and that download competes with the audio stream.
// A blob: copy of the cover is fetched once per cover URL and reused synchronously across
// same-album tracks (and pre-pinned for the upcoming track) so MediaMetadata updates once
// atomically without dropping artwork or causing the system media card to flash.
type PinnedArtwork = {
  src: string;
  controller: AbortController;
  url?: string;
  image?: MediaImage;
  target?: { session: MediaSession; track: NormalizedTrack; info: MediaMetadataInit };
};
let pinned: PinnedArtwork | undefined;
let prepinned: PinnedArtwork | undefined;

function releaseArtworkEntry(entry?: PinnedArtwork) {
  if (!entry) return;
  entry.controller.abort();
  if (entry.url) URL.revokeObjectURL(entry.url);
}

function releaseArtwork() {
  releaseArtworkEntry(pinned);
  pinned = undefined;
  releaseArtworkEntry(prepinned);
  prepinned = undefined;
}

function resolveArtworkUrl(cover?: string): string | undefined {
  if (!cover) return undefined;
  try {
    return new URL(cover, document.baseURI).href;
  } catch {
    // A malformed artwork URL should not hide the track title.
    return undefined;
  }
}

function startArtworkFetch(src: string, target?: PinnedArtwork['target']): PinnedArtwork {
  const entry: PinnedArtwork = { src, controller: new AbortController(), target };
  const publish = (image: MediaImage) => {
    entry.image = image;
    if (pinned === entry && entry.target && publishedTrack === entry.target.track) {
      entry.target.session.metadata = new MediaMetadata({
        ...entry.target.info,
        artwork: [image],
      });
    }
  };
  fetch(src, { signal: entry.controller.signal, priority: 'low' })
    .then((response) => {
      if (!response.ok) throw new Error(`Artwork HTTP ${response.status}`);
      return response.blob();
    })
    .then((blob) => {
      if (entry.controller.signal.aborted || (pinned !== entry && prepinned !== entry)) return;
      entry.url = URL.createObjectURL(blob);
      publish(
        blob.type.startsWith('image/') ? { src: entry.url, type: blob.type } : { src: entry.url },
      );
    })
    .catch(() => {
      if (entry.controller.signal.aborted || (pinned !== entry && prepinned !== entry)) return;
      publish({ src });
    });
  return entry;
}

function prepinNextArtwork(player: APlayer) {
  if (owner !== player || player.destroyed || typeof URL.createObjectURL !== 'function') return;
  const nextSrc = resolveArtworkUrl(player.nextTrack?.cover);
  if (!nextSrc || !/^https?:/i.test(nextSrc) || nextSrc === pinned?.src) {
    if (prepinned && prepinned.src !== nextSrc) {
      releaseArtworkEntry(prepinned);
      prepinned = undefined;
    }
    return;
  }
  if (prepinned?.src === nextSrc) return;
  releaseArtworkEntry(prepinned);
  prepinned = startArtworkFetch(nextSrc);
}

function updateMetadata(session: MediaSession, track: NormalizedTrack, player?: APlayer) {
  if (publishedTrack === track || typeof MediaMetadata === 'undefined') return;
  const info: MediaMetadataInit = { title: track.name, artist: track.artist, album: track.album };
  const src = resolveArtworkUrl(track.cover);
  const pin = !!src && /^https?:/i.test(src) && typeof URL.createObjectURL === 'function';

  if (src && pin) {
    if (pinned?.src === src) {
      pinned.target = { session, track, info };
      if (pinned.image) info.artwork = [pinned.image];
      session.metadata = new MediaMetadata(info);
      publishedTrack = track;
      if (player) prepinNextArtwork(player);
      return;
    }
    if (prepinned?.src === src) {
      const nextPinned = prepinned;
      prepinned = undefined;
      releaseArtworkEntry(pinned);
      pinned = nextPinned;
      pinned.target = { session, track, info };
      if (pinned.image) info.artwork = [pinned.image];
      session.metadata = new MediaMetadata(info);
      publishedTrack = track;
      if (player) prepinNextArtwork(player);
      return;
    }
    releaseArtworkEntry(pinned);
    pinned = undefined;
    session.metadata = new MediaMetadata(info);
    publishedTrack = track;
    pinned = startArtworkFetch(src, { session, track, info });
    if (player) prepinNextArtwork(player);
    return;
  }

  releaseArtworkEntry(pinned);
  pinned = undefined;
  if (src) info.artwork = [{ src }];
  session.metadata = new MediaMetadata(info);
  publishedTrack = track;
  if (player) prepinNextArtwork(player);
}

function syncClock(player: APlayer, overridePosition?: number, ignoreCommitting = false) {
  if (owner !== player) return;
  const { mediaSession: session } = navigator;
  const { duration, currentTime, playbackRate } = player.audio;
  const activeSeek =
    pendingFastSeek &&
    pendingFastSeek.player === player &&
    pendingFastSeek.track === player.currentTrack
      ? pendingFastSeek
      : !ignoreCommitting &&
          committingFastSeek &&
          committingFastSeek.player === player &&
          committingFastSeek.track === player.currentTrack
        ? committingFastSeek
        : undefined;
  const position = overridePosition ?? (activeSeek ? activeSeek.time : currentTime);
  const rateZero = playbackRate === 0;
  // Keep playbackState steady across transient seeks; real stalls emit `waiting` which clears `playing`.
  session.playbackState = playing.has(player) && !rateZero ? 'playing' : 'paused';
  if (
    Number.isFinite(duration) &&
    duration > 0 &&
    Number.isFinite(position) &&
    Number.isFinite(playbackRate)
  ) {
    session.setPositionState?.({
      duration,
      position: Math.max(0, Math.min(position, duration)),
      playbackRate: rateZero ? 1 : playbackRate,
    });
  } else {
    session.setPositionState?.();
  }
}

function seek(player: APlayer, seconds: number | undefined, fastSeek = false) {
  if (player.disableTimeupdate) {
    clearPendingFastSeek();
    syncClock(player);
    return;
  }
  if (
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(player.duration) ||
    player.duration <= 0
  ) {
    return;
  }
  const clamped = Math.max(0, Math.min(seconds, player.duration));
  const track = player.currentTrack;
  const now = performance.now();
  if (
    lastSeek &&
    lastSeek.player === player &&
    lastSeek.track === track &&
    lastSeek.fastSeek === fastSeek &&
    now - lastSeek.at < DUPLICATE_SEEK_WINDOW_MS &&
    Math.abs(clamped - lastSeek.time) < SEEK_TOLERANCE
  ) {
    return;
  }
  const hadPendingFastSeek = pendingFastSeek?.player === player && pendingFastSeek.track === track;
  clearPendingFastSeek();
  if (fastSeek) {
    lastSeek = { player, track, time: clamped, fastSeek: true, at: now };
    lastTimerCommit = undefined;
    // OS scrubbers emit high-frequency `fastSeek: true` events while dragging;
    // keep the system thumb responsive without storming decoder/network seeks.
    const timer = window.setTimeout(() => {
      const entry = pendingFastSeek;
      pendingFastSeek = undefined;
      if (entry && owner === entry.player) {
        commitSeekTarget(entry.player, entry.track, entry.time, true);
      }
    }, FAST_SEEK_COMMIT_MS);
    pendingFastSeek = { player, track, time: clamped, timer };
    syncClock(player, clamped);
    return;
  }
  const nearTimerTarget =
    lastTimerCommit !== undefined &&
    Number.isFinite(player.audio.currentTime) &&
    Math.abs(player.audio.currentTime - lastTimerCommit.time) < TIMER_COMMIT_POSITION_TOLERANCE;
  if (
    !hadPendingFastSeek &&
    lastTimerCommit &&
    lastTimerCommit.player === player &&
    lastTimerCommit.track === track &&
    now - lastTimerCommit.at < TIMER_COMMIT_DEDUP_MS &&
    Math.abs(clamped - lastTimerCommit.time) < SEEK_TOLERANCE &&
    nearTimerTarget
  ) {
    lastTimerCommit = undefined;
    return;
  }
  lastTimerCommit = undefined;
  if (commitSeekTarget(player, track, clamped)) {
    lastSeek = { player, track, time: clamped, fastSeek: false, at: performance.now() };
  } else {
    if (lastSeek?.player === player) lastSeek = undefined;
  }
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
  updateMetadata(navigator.mediaSession, track, player);
  syncClock(player);
}

function relinquish(player: APlayer, clear: boolean) {
  playing.delete(player);
  deferredPlaying.delete(player);
  if (owner !== player) return;
  if (clear) {
    clearPendingFastSeek();
    clearSeekHistory(player);
  } else if (isGaplessHandoff(player)) {
    // Pausing mid-handoff (e.g. inside `emptied`) must not publish the previous track's title
    // paired with the incoming track's duration; `trackchange` publishes the new track once.
    if (pendingFastSeek?.player === player) clearPendingFastSeek();
    const previous = [...playing].pop();
    if (previous) return activate(previous);
    return;
  } else if (pendingFastSeek?.player === player) {
    // Pausing during an active fastSeek preview commits that preview synchronously
    // so the player and OS clock freeze at the exact same position.
    commitPendingMediaSessionSeek(player);
  }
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
    // Defer publishing during a synchronous gapless handoff so `trackchange` emits
    // the new track's title, duration, position, and playing state once atomically.
    // A player already continuously sounding keeps its existing order and ownership.
    if (isGaplessHandoff(player)) {
      if (!playing.has(player)) {
        playing.add(player);
        deferredPlaying.add(player);
      }
      return;
    }
    playing.delete(player);
    playing.add(player);
    deferredPlaying.delete(player);
    activate(player);
  });
  player.on('pause', () => {
    // When native audio ends naturally, browsers emit `pause` with `audio.ended === true`
    // right before `ended`; drop any pending fastSeek preview instead of committing it.
    if (player.audio.ended && pendingFastSeek?.player === player) clearPendingFastSeek();
    relinquish(player, false);
  });
  player.on('destroy', () => relinquish(player, true));
  player.on('listclear', () => {
    clearSeekHistory(player);
    if (pendingFastSeek?.player === player) clearPendingFastSeek();
    if (owner === player) prepinNextArtwork(player);
  });
  player.on('trackchange', ({ track }) => {
    clearSeekHistory(player);
    if (pendingFastSeek?.player === player) clearPendingFastSeek();
    const shouldActivate = deferredPlaying.delete(player) && playing.has(player);
    if (!track) return relinquish(player, true);
    if (shouldActivate) {
      activate(player);
    } else if (owner === player) {
      updateMetadata(navigator.mediaSession, track, player);
      syncClock(player);
    }
  });
  for (const event of ['waiting', 'ended', 'emptied', 'error'] as const) {
    player.on(event, () => {
      if (event !== 'waiting' && pendingFastSeek?.player === player) clearPendingFastSeek();
      // During a synchronous gapless handoff, the successor is already sounding in the worklet:
      // never flash `paused` or publish the next track's duration under the previous track's title.
      if (isGaplessHandoff(player)) {
        if (event === 'waiting' || event === 'error') {
          playing.delete(player);
          deferredPlaying.delete(player);
        }
        return;
      }
      playing.delete(player);
      deferredPlaying.delete(player);
      syncClock(player);
    });
  }
  for (const event of ['seeking', 'seeked', 'durationchange', 'ratechange'] as const) {
    player.on(event, () => {
      if (isGaplessHandoff(player)) {
        return;
      }
      // AlbumAudio fires `seeking` before updating `baseTime` and emits `seeked` synchronously
      // once the landed target is committed; skip the pre-update `seeking` read so OS scrubbers
      // never see a stale bounce back to the pre-seek position.
      if (event === 'seeking' && player.audio === player.albumAudio && !player.audio.seeking) {
        return;
      }
      // `seeked` reflects the actual landed position (which may have been redirected inside `seeking`).
      if (
        event === 'seeked' &&
        lastTimerCommit?.player === player &&
        Number.isFinite(player.audio.currentTime) &&
        Math.abs(player.audio.currentTime - lastTimerCommit.time) >= SEEK_TOLERANCE
      ) {
        lastTimerCommit = undefined;
      }
      syncClock(player, undefined, event === 'seeked');
    });
  }
}
