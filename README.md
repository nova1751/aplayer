<div align="center">

# APlayer

**用 TypeScript 重写的网页音乐播放器：保留经典皮肤，让整张专辑无缝连播。**

[![npm 版本](https://img.shields.io/npm/v/@nova1751/aplayer?logo=npm&color=cb3837)](https://www.npmjs.com/package/@nova1751/aplayer)
[![npm 下载量](https://img.shields.io/npm/dm/@nova1751/aplayer?logo=npm&color=cb3837)](https://www.npmjs.com/package/@nova1751/aplayer)
[![构建与测试](https://github.com/nova1751/aplayer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nova1751/aplayer/actions/workflows/ci.yml)
[![MIT 许可](https://img.shields.io/badge/license-MIT-427d6a)](https://github.com/nova1751/aplayer/blob/main/LICENSE)

[安装](#安装) · [快速上手](#快速上手) · [无缝专辑](#无缝专辑) · [配置项](#配置项) · [API](#api) · [迁移](#从经典-aplayer-迁移) · [English](https://github.com/nova1751/aplayer/blob/main/README.en.md)

<img src="https://raw.githubusercontent.com/nova1751/aplayer/main/.github/assets/album-boundary.png" width="100%" alt="一段 44.1 kHz 录音在两首曲目的交界处保持连续，绿色和金色分别对应前后两首。">

</div>

## 特性

- 🎧 **无缝专辑**：流式边下边播并通过 Web Audio `AudioWorklet` 将下一首精确拼接在当前曲目最后一帧之后，无需等整首下载完即可开播，现场录音和连续专辑切歌不断音。
- 🎨 **经典皮肤**：`new APlayer(options)`、`aplayer-*` 样式类和大部分旧配置可以直接沿用。
- 🧩 **类型完整**：TypeScript strict 编写，提供 ESM、CommonJS 两套类型声明。
- ♿ **可访问**：按钮、进度条和歌单可以用键盘操作，自动化测试包含 axe 检查。
- 📱 **触屏友好**：进度条和音量条统一使用 Pointer Events，支持鼠标、触摸和触控笔。
- 🛡️ **来源可查**：每个版本都由 GitHub Actions 通过 trusted publishing 发布，附带 npm provenance。

## 安装

```bash
npm install @nova1751/aplayer
# 或
pnpm add @nova1751/aplayer
```

不使用构建工具时，可以直接从 CDN 引入：

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@nova1751/aplayer@1/dist/APlayer.min.css">
<script src="https://cdn.jsdelivr.net/npm/@nova1751/aplayer@1/dist/APlayer.min.js"></script>
```

| 接入方式 | 入口 |
| --- | --- |
| ESM / TypeScript | `import APlayer from '@nova1751/aplayer'` |
| CommonJS | `const APlayer = require('@nova1751/aplayer')` |
| `<script>` 标签 | 全局变量 `APlayer` |
| 样式 | `@nova1751/aplayer/style.css`，整个页面引入一次即可 |

## 快速上手

```ts
import APlayer from '@nova1751/aplayer';
import '@nova1751/aplayer/style.css';

const player = new APlayer({
  container: document.getElementById('player')!,
  audio: [
    {
      name: '晚风',
      artist: '某位歌手',
      url: '/music/wanfeng.mp3',
      cover: '/music/wanfeng.jpg',
      lrc: '/music/wanfeng.lrc',
    },
  ],
  lrcType: 3,
});

// 在 Vue、React、Astro 等框架里，组件卸载时销毁播放器
player.destroy();
```

> [!TIP]
> 播放器要在容器挂载之后创建。单页应用切换页面时调用 `player.destroy()`，它会停止播放、取消未完成的请求，并清理事件和 DOM。

## 无缝专辑

| 场景 | 配置 | 播放行为 |
| --- | --- | --- |
| 日常歌单、网络电台 | 默认 | 使用原生 `<audio>`，沿用浏览器的缓冲策略 |
| 连续专辑、现场录音 | `gapless: true`、`order: 'list'` | 在同一个 Web Audio 时钟上把下一首接在当前曲目的最后一帧之后 |
| 已知母带采样率 | `gapless: { sampleRate: 44100 }` | 按母带采样率解码和拼接，最终输出交给浏览器重采样 |

```ts
new APlayer({
  container,
  gapless: { sampleRate: 44100 },
  order: 'list',
  audio: album.tracks,
});
```

需要注意：

- 无缝模式支持 WAV、FLAC、MP3 和 M4A/MP4（AAC/FLAC/Opus）的流式边下边播，收到开头的音频帧即开始播放。下载按水位线控制；网速跟不上时会先攒约 1 秒再继续，不会断断续续地卡顿。
- 跨域音源必须允许 CORS。跳转优先使用 HTTP `Range`，服务器没有声明 `Accept-Ranges` 时也会先尝试；确实不支持时，改为从已下载的数据或从头读取。恒定码率 MP3 跳转精确到帧。播放中途断网会从断开的字节续传，最多重试 3 次。
- 当前曲目剩余 30 秒时开始预缓冲下一首开头片段（短曲立即准备），临时网络错误最多重试一次。
- 编码器在首尾加的填充会被裁掉，衔接精确到采样：MP3 读取 Xing/LAME 信息，并补偿浏览器解码器自带的延迟（运行时实测）；M4A 读取 `elst` 或 `iTunSMPB`。文件本身的静音会保留；编码时没有写入填充信息的文件，结尾可能多出几十毫秒静音。
- 遇到以下情况会从当前位置改用浏览器原生 `<audio>` 继续播放：无法流式解码、起播时连续 4 秒没有数据、播放中下载失败、系统挂起音频输出超过 3 秒。确定无法流式解码的音源会被记住，之后直接原生播放。

## 配置项

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `container` | `.aplayer` 元素 | 播放器容器 |
| `audio` | `[]` | 曲目，可以是单个对象或数组，字段见下表 |
| `fixed` | `false` | 吸底模式 |
| `mini` | `false` | 迷你模式 |
| `autoplay` | `false` | 创建后自动播放，受浏览器自动播放策略限制 |
| `mediaSession` | `true` | 将曲目信息、进度和播放控件同步到系统。页面自行管理 Media Session 时可关闭 |
| `gapless` | `false` | 开启无缝专辑模式，可以传 `{ sampleRate }` |
| `theme` | `'#b7daff'` | 主题色，单首曲目可以用 `theme` 覆盖 |
| `loop` | `'all'` | 循环方式：`'all'`、`'one'`、`'none'` |
| `order` | `'list'` | 播放顺序：`'list'`、`'random'` |
| `preload` | `'auto'` | 预加载方式：`'auto'`、`'metadata'`、`'none'` |
| `volume` | `0.7` | 初始音量，用户调整后会记录到本地 |
| `mutex` | `true` | 一个播放器开始播放时，暂停页面上的其他播放器 |
| `lrcType` | `0` | 歌词来源：`0` 不显示，`1` `lrc` 是歌词文本，`2` 从容器内的 `.aplayer-lrc-content` 读取，`3` `lrc` 是歌词文件地址 |
| `listFolded` | `fixed` 模式下为 `true` | 初始是否折叠歌单 |
| `listMaxHeight` | `'250px'` | 歌单最大高度 |
| `storageName` | `'aplayer-setting'` | 在 `localStorage` 中保存设置所用的键名 |
| `customAudioType` | — | 自定义音源处理器，键名对应曲目的 `type` |

曲目字段：

| 字段 | 说明 |
| --- | --- |
| `url` | 音频地址，必填。`.m3u8` 会在页面已加载 hls.js 时自动用 HLS 播放 |
| `name` / `artist` | 曲名和歌手，也兼容旧字段 `title` / `author` |
| `album` | 可选的专辑名称，用于系统正在播放界面 |
| `cover` | 封面，也兼容旧字段 `pic` |
| `lrc` | 歌词文本或歌词文件地址，取决于 `lrcType` |
| `theme` | 这首曲目的主题色 |
| `type` | 音源类型，默认 `'normal'`，可以设为 `'hls'` 或 `customAudioType` 中的键名 |

### 系统媒体控制

支持 Media Session 的浏览器可以在控制中心或锁屏显示正在播放的曲目。媒体键与页面共用播放、暂停和切歌逻辑。支持进度控制的系统还可以跳转或快进、快退。预加载时仍显示当前曲目，实际切歌时才更新信息。暂停和缓冲时进度停在当前位置。

同页有多个播放器时，最近实际开始播放的实例接管系统控件。页面已有媒体会话管理器时，可设置 `mediaSession: false`。

封面每首只下载一次，以本地副本交给系统，避免浏览器在每次缓冲恢复时重新下载、与音频抢带宽。跨域封面需要允许 CORS；不允许时直接使用封面地址，控制台会出现一条跨域提示，不影响显示和播放。

## API

### 方法

| 方法 | 说明 |
| --- | --- |
| `play()` / `pause()` / `toggle()` | 播放、暂停、切换 |
| `seek(seconds)` | 跳到指定时间 |
| `skipBack()` / `skipForward()` | 上一首、下一首 |
| `volume(value?)` | 读取或设置音量（0 到 1） |
| `theme(color?, index?)` | 修改主题色 |
| `setMode('normal' \| 'mini')` | 切换普通模式和迷你模式 |
| `notice(text, time?, opacity?)` | 显示一条纯文本提示 |
| `list.add(tracks)` / `list.remove(index)` / `list.switch(index)` / `list.clear()` | 管理歌单 |
| `list.show()` / `list.hide()` / `list.toggle()` | 展开或收起歌单 |
| `on(event, callback)` | 订阅事件，返回取消订阅的函数 |
| `destroy()` | 销毁播放器 |
| `currentTrack` | 当前曲目，歌单为空时是 `null` |

### 事件

```ts
const off = player.on('trackchange', ({ track }) => {
  document.title = track ? `${track.name} - ${track.artist}` : '没有在播放';
});

off(); // 不再需要时取消订阅
```

- **播放器事件**：`trackchange`、`listswitch`、`listadd`、`listremove`、`listclear`、`listshow`、`listhide`、`lrcshow`、`lrchide`、`noticeshow`、`noticehide`、`destroy`。
- **媒体事件**：与 `HTMLMediaElement` 同名，如 `play`、`pause`、`timeupdate`、`ended`、`error`。无缝模式下会触发 `play`、`pause`、`playing`、`waiting`、`timeupdate`、`seeking`、`seeked`、`durationchange`、`progress`、`ended`。`loadedmetadata`、`canplay` 等加载类事件和 `volumechange` 只在原生播放时触发。

## 从经典 APlayer 迁移

- **皮肤和构造方式不变。** `new APlayer(options)`、`player.list` 和 `aplayer-*` 样式类继续可用，固定播放器和文章内播放器共用一份控件模板。
- **用事件同步页面状态。** 订阅 `trackchange` 可以在切歌完成后更新标题和封面。清空歌单时，回调收到的 `track` 是 `null`。
- **配置会被复制。** 播放器会复制传入的配置和曲目，之后请通过 `player.list` 修改歌单。值为 `undefined` 的配置项会被忽略，组件透传未设置的属性时不会覆盖默认值。
- **异步自定义音源。** `customAudioType` 中的处理器可以返回 Promise，第四个参数是 `AbortSignal`。异步拿到地址后，先检查 `signal.aborted` 再设置 `audio.src`。
- **旧方法仍然保留。** `switchAudio`、`addAudio`、`removeAudio` 还能用，新代码建议改用 `player.list` 上的方法。

## 开发

<details>
<summary>本地开发、测试与发版流程</summary>

使用 `.node-version` 中的 Node.js 和 `package.json` 中声明的 pnpm 版本：

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium firefox webkit
```

| 命令 | 作用 |
| --- | --- |
| `pnpm run check` | Biome 规范与格式检查、TypeScript 类型检查、单元测试 |
| `pnpm run format` | 格式化代码 |
| `pnpm run build` | 生成 ESM、CommonJS、`<script>` 脚本、CSS 和类型声明 |
| `pnpm test` | 单元测试，以及 Chromium、Firefox、WebKit 浏览器测试，覆盖无缝播放、歌词、键盘操作、挂载卸载和 axe 检查 |
| `pnpm run test:package` | 打包后在临时项目中离线安装，验证类型入口并测试安装后的包 |

音频测试会把同一段录音切成三首，逐帧比较播放器输出与完整录音。没有声卡的 Linux 环境需要虚拟音频输出。CI 在 Playwright 官方容器中按浏览器并行测试，并启动 PulseAudio 虚拟声卡；失败的浏览器测试会自动重试一次，在报告中标记为 flaky。只修改 Markdown 文档的提交不会触发 CI。

**发版：** 修改 `package.json` 的版本号并推送到 `main`，然后推送同名的 `v*` 标签。标签会触发完整测试，通过后生成附带安装包的 GitHub Release 草稿。发布草稿后，[`publish.yml`](https://github.com/nova1751/aplayer/blob/main/.github/workflows/publish.yml) 会重新打包并与草稿附件逐字节比对，一致才通过 OIDC 发布到 npm（附带 provenance）。如果发布步骤因外部服务临时故障失败，重跑失败的 job 即可；已经发布的版本会被跳过，不会重复发布。

</details>

## 许可与致谢

[MIT](https://github.com/nova1751/aplayer/blob/main/LICENSE)。本项目基于 [DIYgod/APlayer](https://github.com/DIYgod/APlayer/tree/v1.10.1) 1.10.1 独立维护，感谢原作者和所有贡献者。
