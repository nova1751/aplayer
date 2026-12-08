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

如果掌握专辑母带的采样率，可写成 `gapless: { sampleRate: 44100 }`（或专辑实际的采样率）。这样浏览器在同一采样率下解码并拼接分轨，输出设备需要的重采样发生在整条音频流上。`gapless: true` 使用浏览器默认的输出采样率。对 MP3、AAC 等有损文件，接缝还取决于文件的 encoder delay / padding 元数据以及浏览器的解码结果。

包提供 ES module、CommonJS 及对应的 TypeScript 声明，也提供传统浏览器脚本入口。直接使用脚本标签时，加载 `dist/APlayer.min.css` 与 `dist/APlayer.min.js` 后即可使用全局构造函数 `APlayer`。

## UI 与站点接入

内嵌和固定播放器共用静态模板 `src/template/player.html`。歌单和歌词使用浏览器 DOM API 构建，内容作为文本渲染。交互在 `src/js/controller.js`，播放顺序由 `player.js` 决定，解码和声音调度在 `album-audio.ts`。修改按钮或修复接缝时可以分别测试。

核心沿用原生按钮和 `aplayer-*` 样式接口。播放和切歌按钮支持 Enter / 空格，进度条获得焦点后可用方向键前后移动 5 秒，也可用 Home / End 定位。博客和主页都可以加载同一个包。Vue 或 React 页面可以在挂载后创建实例，在卸载时销毁；站点可以自行选择组件库和皮肤。

```js
renderTrack(player.currentTrack);
const unsubscribe = player.on('trackchange', ({ track }) => {
  renderTrack(track); // 切歌已完成，清空列表时为 null。
});
unsubscribe();    // 释放这个订阅
player.destroy(); // 页面卸载时释放音频、定时器和交互监听
```

## 从 APlayer 1.10.1 迁移

保留 `new APlayer(options)`、旧字段别名、列表方法和 `aplayer-*` 皮肤类。播放器复制传入的配置和曲目。更新列表请使用 `player.list` 的方法。`notice(text)` 按纯文本显示。销毁后可用同一容器切换内嵌和固定布局。

`lrcType: 3` 在切歌、清空和销毁时取消未完成的歌词请求。内置歌词解析支持多时间戳和毫秒 `[offset:]`。自定义音源处理器可以返回 Promise，第四个参数是 AbortSignal。异步取得真实地址后，先检查 `signal.aborted` 再设置 `audio.src`。播放器会等待处理器完成后开始播放。

## 开发和发布

使用 Node.js 24。运行 `npm ci`、`npx playwright install --with-deps chromium firefox webkit` 和 `npm test`。Linux 无声卡环境需要启动 PulseAudio 并提供一个输出设备（虚拟输出即可）。已有 Chromium 的环境可以设置 `CHROMIUM_PATH`。运行 `npm run test:package` 会打包、从该文件在临时项目中离线安装，再对安装后的播放器执行浏览器测试。测试会把同一段连续录音切成三首，并逐帧比较播放器输出与整段录音。

推送与 `package.json` 版本一致的 Git 标签（如 `v1.2.0`），会运行测试并把安装包附在 GitHub Release 草稿中。

`.github/workflows/publish.yml` 在发布 GitHub Release 时校验标签、验证安装包，并将同一份归档公开发布到 npm。首次发布可由有权限的维护者运行 `npm publish <已测试的.tgz> --access public`。后续自动发布在 npm 的 Trusted publishing 中绑定 GitHub 仓库 `nova1751/aplayer` 和工作流 `publish.yml`。该工作流使用 OIDC。

从仓库根目录运行 `npm run build` 和 `python3 -m http.server 8000`，打开 `http://localhost:8000/examples/album/` 即可比较三段播放与同一段完整录音。

## 许可

APlayer 原作由 DIYgod 发布，使用 MIT 许可证。本包从上游标签 v1.10.1 衍生，独立维护和编号。[上游源码](https://github.com/DIYgod/APlayer/tree/v1.10.1)
