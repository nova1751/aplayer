<div align="center">

# APlayer

A TypeScript music player for the web. Keep the classic APlayer skin and play a continuously recorded album across track boundaries.

**[Installation](#installation)** · **[Playback](#playback)** · **[Migration](#migration)** · **[简体中文](./README.md)**

[![Build and tests](https://github.com/nova1751/aplayer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nova1751/aplayer/actions/workflows/ci.yml)
[![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](./tsconfig.json)
[![MIT license](https://img.shields.io/badge/license-MIT-427d6a)](./LICENSE)

<img src="./.github/assets/album-boundary.png" width="100%" alt="Two parts of one 44.1 kHz recording share a continuous waveform across the track boundary.">

</div>

## Installation

Import the default constructor from `@nova1751/aplayer` and load `@nova1751/aplayer/style.css` once. Create the player after its container mounts and call `player.destroy()` when it unmounts.

| Environment | Entry point |
| --- | --- |
| TypeScript, Astro, Vue or plain JavaScript | Default ESM export with declarations generated from source |
| CommonJS | `require('@nova1751/aplayer')` returns the constructor |
| Classic script tags | Load `dist/APlayer.min.css` and `dist/APlayer.min.js` to use the global `APlayer` |

Before the first npm release, extract the `npm-package` CI artifact and run `npm install ./nova1751-aplayer-1.3.1.tgz`. After publication, use `npm install @nova1751/aplayer`. [Build artifacts](https://github.com/nova1751/aplayer/actions/workflows/ci.yml) · [Releases](https://github.com/nova1751/aplayer/releases)

## Playback

Native audio is the default. For a continuous album, set `gapless: true` and `order: 'list'`. When the source sample rate is known, use a value such as `gapless: { sampleRate: 44100 }` to decode and join tracks at that rate before output resampling.

The player decodes the current and following tracks and schedules their boundary on one Web Audio clock. Cross-origin sources require CORS and the next track must finish decoding in time. Silence in the recording is preserved. Lossy formats also depend on encoder padding metadata and browser decoding. Unreadable sources fall back to native audio, where a gap is possible.

## Migration

Classic `aplayer-*` skin classes, the constructor and playlist methods remain available. The player copies input options and tracks. Use `player.list` to edit the queue and `player.currentTrack` to read the current selection. The `trackchange` event fires after selection changes. Its track is `null` when the playlist is cleared. Each call to `player.on()` returns an unsubscribe function.

Remote lyrics are cancelled when switching tracks, clearing the queue or destroying the player. Notices render plain text. Custom source handlers can return a Promise and receive an `AbortSignal` as their fourth argument. Check it before assigning an asynchronously resolved URL to the media element.

## Development

Use the Node.js version in `.node-version` and pnpm version in `package.json`. Local development and CI share `pnpm-lock.yaml`. Run `pnpm install --frozen-lockfile`, then install the three browser engines with `pnpm exec playwright install --with-deps chromium firefox webkit`. Headless Linux needs a working audio output, such as a PulseAudio null sink.

| Command | Purpose |
| --- | --- |
| `pnpm run check` | Run Biome lint and formatting checks, strict TypeScript checks and unit tests |
| `pnpm run format` | Format TypeScript and JSON files |
| `pnpm run test:unit` | Check track normalization, subscriptions and time formatting with the Node.js test runner |
| `pnpm run build` | Build all JavaScript entry points, styles and declarations |
| `pnpm test` | Unit and browser tests for sample-accurate playback, lyrics, keyboard navigation, lifecycle and axe accessibility checks |
| `pnpm run test:package` | Install the tarball offline, verify its type exports and test the installed player |

Push a version tag matching `package.json` to prepare a GitHub Release draft with the verified tarball. Publishing the release invokes the npm workflow using OIDC. [Release workflow](./.github/workflows/publish.yml)

## License

Independently maintained under the MIT license, based on APlayer 1.10.1 by DIYgod. [Upstream source](https://github.com/DIYgod/APlayer/tree/v1.10.1) · [LICENSE](./LICENSE)
