# @nova1751/aplayer

APlayer 的独立发行版，基于 DIYgod 的 APlayer 1.10.1，沿用播放器界面、歌单和 LRC 歌词，为连续专辑增加可选的 Web Audio 无缝播放。

## 安装

```sh
npm install @nova1751/aplayer
```

页面放置 `<div id="album"></div>`，然后创建播放器。

```js
import APlayer from '@nova1751/aplayer';
import '@nova1751/aplayer/style.css';

const player = new APlayer({
  container: document.querySelector('#album'),
  gapless: true,
  order: 'list',
  loop: 'none',
  audio: [
    { name: '第一乐章', artist: '演奏者', url: '/music/01.flac' },
    { name: '第二乐章', artist: '演奏者', url: '/music/02.flac' },
  ],
});
```

用户点击播放后，播放器解码当前曲和下一首，在同一 Web Audio 时钟上把下一首排到当前曲的最后一帧之后。暂停、拖动、跳曲和更换循环模式时会取消或更新预约。文件中原有的静音会保留。销毁播放器时调用 `player.destroy()` 释放资源。

`gapless` 默认为 `false`。普通可解码音频适用，跨域文件需要最终音源支持 CORS。首曲需要下载、解码后才开始播放，两首长录音可能占用较多内存。下一首未及时准备好时可能有间隔。浏览器不能读取或解码某首音频时，会尝试用原生音频元素播放该曲。HLS 和自定义音源处理器使用原生音频元素。启用无缝播放后，`player.audio` 可能是提供媒体时钟的适配器。

包提供 ES module、CommonJS 和传统浏览器脚本入口。直接使用脚本标签时，加载 `dist/APlayer.min.css` 与 `dist/APlayer.min.js` 后即可使用全局构造函数 `APlayer`。

## 开发和发布

使用 Node.js 24。运行 `npm ci`、`npx playwright install chromium` 和 `npm test`。已有 Chromium 的环境可以设置 `CHROMIUM_PATH`。运行 `npm run test:package` 会打包、从该文件在临时项目中离线安装，再对安装后的播放器执行浏览器测试。测试会把同一段连续录音切成三首，并逐帧比较播放器输出与整段录音。

`.github/workflows/publish.yml` 在发布 GitHub Release 时校验标签、验证安装包，并将同一份归档公开发布到 npm。首次发布可由有权限的维护者运行 `npm publish <已测试的.tgz> --access public`。后续自动发布在 npm 的 Trusted publishing 中绑定 GitHub 仓库 `nova1751/aplayer` 和工作流 `publish.yml`。该工作流使用 OIDC。

## 许可

APlayer 原作由 DIYgod 发布，使用 MIT 许可证。本包从上游标签 v1.10.1 衍生，独立维护和编号。art-template 的运行时许可证位于 `licenses/`。[上游源码](https://github.com/DIYgod/APlayer/tree/v1.10.1)
