<div align="center">

# APlayer

用 TypeScript 编写的网页音乐播放器。保留经典 APlayer 皮肤，让连续录制的专辑在切换曲名时也能接着上一帧播放。

**[安装](#安装)** · **[播放模式](#播放模式)** · **[迁移](#从经典-aplayer-迁移)** · **[English](./README.en.md)**

[![构建与测试](https://github.com/nova1751/aplayer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nova1751/aplayer/actions/workflows/ci.yml)
[![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](./tsconfig.json)
[![MIT 许可](https://img.shields.io/badge/license-MIT-427d6a)](./LICENSE)

<img src="./.github/assets/album-boundary.png" width="100%" alt="一段 44.1 kHz 录音在两首曲目的交界处保持连续，绿色和金色分别对应前后两首。">

</div>

## 安装

在项目中安装 `@nova1751/aplayer`，从包根导入 `APlayer`，并引入一次 `@nova1751/aplayer/style.css`。页面挂载后创建播放器，卸载时调用 `player.destroy()`。

| 接入方式 | 入口 |
| --- | --- |
| TypeScript、Astro、Vue 或原生 JavaScript | ESM 默认导出，附带从源码生成的类型声明 |
| CommonJS | `require('@nova1751/aplayer')` 返回构造函数 |
| 传统网页 | 加载 `dist/APlayer.min.css` 和 `dist/APlayer.min.js`，使用全局 `APlayer` |

npm 发布前可以下载 CI 中的 `npm-package` 构建产物，解压后用 `npm install ./nova1751-aplayer-1.3.1.tgz` 安装。发布后使用 `npm install @nova1751/aplayer`。[构建产物](https://github.com/nova1751/aplayer/actions/workflows/ci.yml) · [版本记录](https://github.com/nova1751/aplayer/releases)

## 播放模式

| 场景 | 配置 | 播放行为 |
| --- | --- | --- |
| 日常歌单、网络电台 | 默认 | 使用原生音频元素，沿用浏览器的缓冲策略 |
| 连续专辑、现场录音 | `gapless: true`、`order: 'list'` | 在同一 Web Audio 时钟上把下一首排到当前曲目的最后一帧之后 |
| 已知专辑采样率 | 如 `gapless: { sampleRate: 44100 }` | 在母带采样率下解码和拼接，由浏览器处理最终输出重采样 |

专辑模式会解码当前曲和下一首。跨域音源需要允许 CORS，下一首也需要在切歌前完成解码。文件自带的静音会保留，有损音频的接缝还取决于编码填充信息及浏览器解码结果。读取或解码失败时会尝试原生播放，此时可能出现停顿。

## 从经典 APlayer 迁移

- **保留皮肤。** `new APlayer(options)`、`player.list` 和 `aplayer-*` 样式类继续适用。固定播放器与文章内播放器共用一份控件模板。
- **同步页面状态。** `player.currentTrack` 返回当前曲目。订阅 `trackchange` 可以在切换完成后更新标题和封面，清空列表时收到 `null` 曲目。`player.on()` 返回取消订阅函数。
- **管理歌单与歌词。** 播放器会复制传入的配置和曲目。通过 `player.list` 修改列表。远程歌词会在切歌、清空和销毁时取消请求；`notice(text)` 显示纯文本。
- **接入自定义音源。** 处理器支持 Promise，第四个参数为 `AbortSignal`。异步获取音频地址后，检查 `signal.aborted` 再设置 `audio.src`。

## 开发与发布

开发环境使用 `.node-version` 中的 Node.js 和 `package.json` 中的 pnpm 版本，本地和 CI 共用 `pnpm-lock.yaml`。先运行 `pnpm install --frozen-lockfile`，再用 `pnpm exec playwright install --with-deps chromium firefox webkit` 安装测试浏览器。Linux 无声卡环境需要可用的音频输出，CI 使用 PulseAudio 虚拟输出。

| 命令 | 验证内容 |
| --- | --- |
| `pnpm run check` | 检查 Biome 代码规范与格式、TypeScript 类型，并运行单元测试 |
| `pnpm run format` | 统一 TypeScript 和 JSON 文件的格式 |
| `pnpm run test:unit` | 使用 Node.js 测试运行器检查曲目信息、订阅和时间格式 |
| `pnpm run build` | 生成 ESM、CommonJS、传统脚本、CSS 和类型声明 |
| `pnpm test` | 运行单元测试和浏览器测试，覆盖无缝播放、歌词、键盘选曲、挂载与卸载，以及 axe 可访问性检查 |
| `pnpm run test:package` | 打包并在临时项目中离线安装，验证类型入口并对安装后的包运行浏览器测试 |

音频测试把同一段录音切成三首，在 Chromium、Firefox 和 WebKit 中逐帧比较播放器输出与完整录音。推送与包版本一致的 Git 标签后，CI 将验证过的安装包附到 GitHub Release 草稿。发布 Release 会触发 npm 发布工作流，使用 OIDC 认证。[发布流程](./.github/workflows/publish.yml)

## 许可与致谢

本项目基于 DIYgod 的 APlayer 1.10.1 独立维护，使用 MIT 许可证。[上游项目](https://github.com/DIYgod/APlayer/tree/v1.10.1) · [LICENSE](./LICENSE)
