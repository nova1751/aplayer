<div align="center">

# APlayer

**A TypeScript rewrite of the web music player: the classic skin, with gapless album playback.**

[![npm version](https://img.shields.io/npm/v/@nova1751/aplayer?logo=npm&color=cb3837)](https://www.npmjs.com/package/@nova1751/aplayer)
[![npm downloads](https://img.shields.io/npm/dm/@nova1751/aplayer?logo=npm&color=cb3837)](https://www.npmjs.com/package/@nova1751/aplayer)
[![Build and tests](https://github.com/nova1751/aplayer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nova1751/aplayer/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-427d6a)](https://github.com/nova1751/aplayer/blob/main/LICENSE)

[Install](#install) · [Quick start](#quick-start) · [Gapless albums](#gapless-albums) · [Options](#options) · [API](#api) · [Migration](#migrating-from-classic-aplayer) · [简体中文](https://github.com/nova1751/aplayer/blob/main/README.md)

<img src="https://raw.githubusercontent.com/nova1751/aplayer/main/.github/assets/album-boundary.png" width="100%" alt="Two parts of one 44.1 kHz recording share a continuous waveform across the track boundary.">

</div>

## Features

- 🎧 **Gapless albums**: Web Audio schedules the next track right after the last frame of the current one, so live recordings and continuous albums never break at a track change.
- 🎨 **Classic skin**: `new APlayer(options)`, the `aplayer-*` classes and most legacy options keep working.
- 🧩 **Fully typed**: written in strict TypeScript, with declarations for both ESM and CommonJS.
- ♿ **Accessible**: buttons, the progress bar and the playlist work from the keyboard, and the test suite runs axe checks.
- 📱 **Touch friendly**: the progress and volume bars use Pointer Events for mouse, touch and pen.
- 🛡️ **Verifiable builds**: every release is published from GitHub Actions through trusted publishing, with npm provenance.

## Install

```bash
npm install @nova1751/aplayer
# or
pnpm add @nova1751/aplayer
```

Without a bundler, load it from a CDN:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@nova1751/aplayer@1/dist/APlayer.min.css">
<script src="https://cdn.jsdelivr.net/npm/@nova1751/aplayer@1/dist/APlayer.min.js"></script>
```

| Environment | Entry point |
| --- | --- |
| ESM / TypeScript | `import APlayer from '@nova1751/aplayer'` |
| CommonJS | `const APlayer = require('@nova1751/aplayer')` |
| `<script>` tag | Global `APlayer` |
| Styles | `@nova1751/aplayer/style.css`, imported once per page |

## Quick start

```ts
import APlayer from '@nova1751/aplayer';
import '@nova1751/aplayer/style.css';

const player = new APlayer({
  container: document.getElementById('player')!,
  audio: [
    {
      name: 'Evening Breeze',
      artist: 'Some Artist',
      url: '/music/evening-breeze.mp3',
      cover: '/music/evening-breeze.jpg',
      lrc: '/music/evening-breeze.lrc',
    },
  ],
  lrcType: 3,
});

// In Vue, React, Astro and similar frameworks, destroy the player on unmount
player.destroy();
```

> [!TIP]
> Create the player after its container is mounted. In single-page apps, call `player.destroy()` when leaving the page. It stops playback, cancels pending requests and cleans up listeners and DOM.

## Gapless albums

| Use case | Options | Behaviour |
| --- | --- | --- |
| Everyday playlists, web radio | Default | Native `<audio>` with the browser's own buffering |
| Continuous albums, live recordings | `gapless: true`, `order: 'list'` | Schedules the next track right after the last frame of the current one on a single Web Audio clock |
| Known master sample rate | `gapless: { sampleRate: 44100 }` | Decodes and joins tracks at that rate and leaves output resampling to the browser |

```ts
new APlayer({
  container,
  gapless: { sampleRate: 44100 },
  order: 'list',
  audio: album.tracks,
});
```

Keep in mind:

- Gapless mode streams WAV, FLAC, MP3 and M4A/MP4 (AAC/FLAC/Opus) progressively, starting playback as soon as the first audio frames decode. Downloads follow buffer watermarks; when the network falls behind, playback waits for about a second of audio before continuing rather than stuttering.
- Cross-origin sources must allow CORS. Seeking uses HTTP `Range` requests, also tried when a server does not advertise `Accept-Ranges`; servers without Range support are read from already downloaded data or from the start. Constant-bitrate MP3 seeks land on the exact frame. A connection dropped mid-track resumes from the byte it lost, up to three times.
- The next track starts pre-buffering its leading seconds in the final 30 seconds (or immediately for shorter tracks). A transient network failure is retried once.
- Encoder priming and padding are trimmed so tracks join sample-accurately: MP3 reads Xing/LAME metadata and compensates for the browser decoder's own delay (measured at runtime); M4A reads `elst` or `iTunSMPB`. Silence in the files is preserved; files encoded without padding metadata can end with a few tens of milliseconds of extra silence.
- Playback continues from the current position in a native `<audio>` element when a source cannot be stream-decoded, nothing arrives for four seconds at startup, a download fails mid-track, or the system suspends audio output for more than three seconds. Sources that cannot be stream-decoded are remembered and play natively from then on.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `container` | The `.aplayer` element | Player container |
| `audio` | `[]` | One track or an array of tracks, see the fields below |
| `fixed` | `false` | Fixed (sticky bottom) mode |
| `mini` | `false` | Mini mode |
| `autoplay` | `false` | Start playing after creation, subject to browser autoplay policy |
| `mediaSession` | `true` | Share track metadata, playback controls and progress with the OS. Disable when the host manages its own Media Session |
| `gapless` | `false` | Enable gapless album mode, optionally `{ sampleRate }` |
| `theme` | `'#b7daff'` | Theme color, overridable per track with `theme` |
| `loop` | `'all'` | `'all'`, `'one'` or `'none'` |
| `order` | `'list'` | `'list'` or `'random'` |
| `preload` | `'auto'` | `'auto'`, `'metadata'` or `'none'` |
| `volume` | `0.7` | Initial volume. User changes are remembered locally |
| `mutex` | `true` | Pause other players on the page when this one starts |
| `lrcType` | `0` | Lyrics source: `0` none, `1` `lrc` holds the lyrics text, `2` read from `.aplayer-lrc-content` in the container, `3` `lrc` is a lyrics file URL |
| `listFolded` | `true` in fixed mode | Start with the playlist folded |
| `listMaxHeight` | `'250px'` | Maximum playlist height |
| `storageName` | `'aplayer-setting'` | `localStorage` key for saved settings |
| `customAudioType` | — | Custom source handlers, keyed by track `type` |

Track fields:

| Field | Description |
| --- | --- |
| `url` | Audio URL, required. `.m3u8` plays through HLS when hls.js is loaded on the page |
| `name` / `artist` | Title and artist. The legacy `title` / `author` also work |
| `album` | Optional album name for the system Now Playing display |
| `cover` | Cover image. The legacy `pic` also works |
| `lrc` | Lyrics text or lyrics file URL, depending on `lrcType` |
| `theme` | Theme color for this track |
| `type` | Source type, `'normal'` by default. Can be `'hls'` or a key of `customAudioType` |

### System media controls

Browsers with Media Session support can show the current track in Control Center or on the lock screen. Media keys use the same play, pause and playlist actions as the page. Supported systems can also seek, rewind and fast-forward. Preloading leaves the current track on screen until the transition. The timeline stops while paused or buffering.

When several players share a page, the most recent one to start playback owns the controls. Set `mediaSession: false` if the page already manages its media session.

Each cover is downloaded once and handed to the system as a local copy, so the browser does not fetch it again whenever playback resumes after buffering, which would compete with the audio download. Cross-origin covers need CORS for this; without it the cover URL is used directly and the console shows a CORS message, with no effect on display or playback.

## API

### Methods

| Method | Description |
| --- | --- |
| `play()` / `pause()` / `toggle()` | Play, pause, toggle |
| `seek(seconds)` | Jump to a time |
| `skipBack()` / `skipForward()` | Previous and next track |
| `volume(value?)` | Get or set the volume (0 to 1) |
| `theme(color?, index?)` | Change the theme color |
| `setMode('normal' \| 'mini')` | Switch between normal and mini mode |
| `notice(text, time?, opacity?)` | Show a plain-text notice |
| `list.add(tracks)` / `list.remove(index)` / `list.switch(index)` / `list.clear()` | Manage the playlist |
| `list.show()` / `list.hide()` / `list.toggle()` | Expand or fold the playlist |
| `on(event, callback)` | Subscribe to an event. Returns an unsubscribe function |
| `destroy()` | Destroy the player |
| `currentTrack` | The current track, or `null` when the playlist is empty |

### Events

```ts
const off = player.on('trackchange', ({ track }) => {
  document.title = track ? `${track.name} - ${track.artist}` : 'Nothing playing';
});

off(); // unsubscribe when no longer needed
```

- **Player events**: `trackchange`, `listswitch`, `listadd`, `listremove`, `listclear`, `listshow`, `listhide`, `lrcshow`, `lrchide`, `noticeshow`, `noticehide`, `destroy`.
- **Media events**: named after `HTMLMediaElement` events, such as `play`, `pause`, `timeupdate`, `ended` and `error`. Gapless mode fires `play`, `pause`, `playing`, `waiting`, `timeupdate`, `seeking`, `seeked`, `durationchange`, `progress` and `ended`. Loading events such as `loadedmetadata` and `canplay`, and `volumechange`, only fire during native playback.

## Migrating from classic APlayer

- **Same skin and constructor.** `new APlayer(options)`, `player.list` and the `aplayer-*` classes still work. The fixed and inline players share one control template.
- **Sync page state with events.** Subscribe to `trackchange` to update the title and cover after a switch. When the playlist is cleared, `track` is `null`.
- **Options are copied.** The player copies the options and tracks you pass in, so edit the queue through `player.list`. Options set to `undefined` are ignored, so component wrappers that forward unset props don't override defaults.
- **Async custom sources.** Handlers in `customAudioType` may return a Promise and receive an `AbortSignal` as their fourth argument. Check `signal.aborted` before assigning an asynchronously resolved URL to `audio.src`.
- **Legacy methods remain.** `switchAudio`, `addAudio` and `removeAudio` still work. Prefer the methods on `player.list` in new code.

## Development

<details>
<summary>Local development, tests and releases</summary>

Use the Node.js version in `.node-version` and the pnpm version declared in `package.json`:

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium firefox webkit
```

| Command | Purpose |
| --- | --- |
| `pnpm run check` | Biome lint and format checks, TypeScript checks and unit tests |
| `pnpm run format` | Format the code |
| `pnpm run build` | Build ESM, CommonJS, the `<script>` bundle, CSS and declarations |
| `pnpm test` | Unit tests plus Chromium, Firefox and WebKit tests for gapless playback, lyrics, keyboard use, mounting and unmounting, and axe checks |
| `pnpm run test:package` | Pack, install the tarball offline in a temporary project, check type entry points and test the installed package |

The audio tests cut one recording into three tracks and compare the player's output with the full recording frame by frame. Headless Linux needs a virtual audio output. CI tests each browser in parallel in the official Playwright container with a PulseAudio virtual sink; a failing browser test is retried once and reported as flaky. Commits that only change Markdown docs do not trigger CI.

**Releasing:** bump the version in `package.json` and push to `main`, then push a matching `v*` tag. The tag runs the full test suite and then creates a GitHub Release draft with the tarball attached. Publishing the draft runs [`publish.yml`](https://github.com/nova1751/aplayer/blob/main/.github/workflows/publish.yml), which rebuilds the package, checks it is byte-identical to the draft's attachment, and publishes it to npm through OIDC with provenance. If publishing fails on a transient outage of an external service, rerun the failed job; an already published version is skipped, never published twice.

</details>

## License

[MIT](https://github.com/nova1751/aplayer/blob/main/LICENSE). Independently maintained, based on [DIYgod/APlayer](https://github.com/DIYgod/APlayer/tree/v1.10.1) 1.10.1. Thanks to the original author and all contributors.
