import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

import { rate, wav } from './wav.ts';

// Off the 128-frame Web Audio render quantum and the MP3 frame boundary.
const lengths = [28739, 33617, 41951];

async function testAlbum(
  page: Page,
  frames = lengths,
  gapless: true | { sampleRate: number } = true,
) {
  const urls = frames.map((_, i) => `/test-album/track-${i}.wav`);
  let offset = 0;
  for (const [i, n] of frames.entries()) {
    const body = wav(offset, n);
    await page.route(`**${urls[i]}`, (route) => route.fulfill({ body, contentType: 'audio/wav' }));
    offset += n;
  }
  await page.goto('/');
  await page.evaluate(
    async ({ urls, gapless }) => {
      const url = '/aplayer.mjs';
      const { default: APlayer } = await import(url);
      const player = new APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless,
        preload: 'none',
        audio: urls.map((url, i) => ({ name: `Track ${i + 1}`, url })),
      });
      Object.assign(window, { player });
    },
    { urls, gapless },
  );
  return page.locator('#player');
}

test('album renders both boundaries frame for frame through APlayer @mobile', async ({ page }) => {
  const total = lengths.reduce((a, b) => a + b, 0);
  // Render the unsplit recording on a second input of the same render clock.
  // The worklet copies both signals, sends one message and outputs silence.
  await page.addInitScript(
    ({ total }) => {
      localStorage.setItem('aplayer-setting', '{"volume":1}');
      const code = `
      class Tap extends AudioWorkletProcessor {
        constructor() {
          super();
          this.actualWritten = 0;
          this.controlWritten = 0;
          this.actualStarted = false;
          this.controlStarted = false;
          this.actual = new Float32Array(${total}).fill(NaN);
          this.control = new Float32Array(${total}).fill(NaN);
        }
        process(inputs, outputs) {
          for (let i = 0; i < outputs[0][0].length; i++) {
            const actual = inputs[0][0]?.[i] ?? 0;
            const control = inputs[1][0]?.[i] ?? 0;
            if (!this.actualStarted && actual !== 0) this.actualStarted = true;
            if (this.actualStarted && this.actualWritten < ${total}) {
              this.actual[this.actualWritten++] = actual;
            }
            if (!this.controlStarted && control !== 0) this.controlStarted = true;
            if (this.controlStarted && this.controlWritten < ${total}) {
              this.control[this.controlWritten++] = control;
            }
          }
          if (this.actualWritten < ${total} || this.controlWritten < ${total}) return true;
          this.port.postMessage([this.actual, this.control], [this.actual.buffer, this.control.buffer]);
          return false;
        }
      }
      registerProcessor('tap', Tap);`;
      const tapModule = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const Original = window.AudioContext;
      window.AudioContext = class extends Original {
        private connected?: Promise<void>;
        private reference?: AudioBufferSourceNode;
        private readonly loadModule: (url: string) => Promise<void>;
        constructor(options?: AudioContextOptions) {
          super({ sampleRate: 48000, ...options });
          // APlayer awaits its own worklet module before playback, and skips resume() on a
          // context that already runs (Chromium), so gate playback on the tap there too.
          const worklet = this.audioWorklet;
          const addModule = worklet.addModule.bind(worklet);
          this.loadModule = (url) => addModule(url);
          worklet.addModule = async (url, moduleOptions) => {
            await Promise.all([addModule(url, moduleOptions), this.connected]);
          };
        }
        override createGain() {
          const gain = super.createGain();
          this.connected = this.loadModule(tapModule).then(() => {
            const tap = new AudioWorkletNode(this, 'tap', { numberOfInputs: 2 });
            tap.port.onmessage = ({ data }) => Object.assign(window, { rendered: data });
            gain.connect(tap, 0, 0);
            tap.connect(this.destination);
            this.reference = super.createBufferSource();
            this.reference.buffer = (window as Window & { master?: AudioBuffer }).master!;
            this.reference.connect(tap, 0, 1);
            if (this.state === 'running') this.startReference();
          });
          return gain;
        }
        override async resume() {
          await Promise.all([super.resume(), this.connected]);
          this.startReference();
        }
        private startReference() {
          if (!this.reference) return;
          this.reference.start();
          this.reference = undefined;
        }
      };
    },
    { total },
  );
  const album = await testAlbum(page, lengths, { sampleRate: rate });
  await page.route('**/test-album/reference.wav', (route) =>
    route.fulfill({ body: wav(0, total), contentType: 'audio/wav' }),
  );
  await page.evaluate(async (rate) => {
    const whole = await (await fetch('/test-album/reference.wav')).arrayBuffer();
    const master = await new OfflineAudioContext(1, 1, rate).decodeAudioData(whole);
    Object.assign(window, { master });
  }, rate);
  await album.locator('.aplayer-button').click();
  await expect(album.locator('.aplayer-title')).toHaveText('Track 3');
  await page.waitForFunction(() => 'rendered' in window);
  const difference = await page.evaluate(() => {
    const { rendered, master } = window as Window & {
      rendered?: Float32Array[];
      master?: AudioBuffer;
    };
    const [actual, control] = rendered!;
    const pcm = master!.getChannelData(0);
    // Compare at the resolution of the 16-bit source (including its zero crossings).
    const differs = (a: number, b: number) =>
      !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 0.25 / 32768;
    return {
      splitVsWhole: actual!.findIndex((v, i) => differs(v, control![i]!)),
      wholeVsSource: control!.findIndex((v, i) => differs(v, pcm[i]!)),
    };
  });
  expect(difference).toEqual({ splitVsWhole: -1, wholeVsSource: -1 });
});

test('pausing cancels scheduled sound and a manual selection replaces the queue', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2, rate * 2]);
  await album.locator('.aplayer-button').click();
  await expect(album.locator('.aplayer-dtime')).toHaveText('00:02');
  await album.locator('.aplayer-button').click();
  await page.waitForTimeout(2300);
  await expect(album.locator('.aplayer-title')).toHaveText('Track 1');
  await expect(album.locator('.aplayer-button')).toHaveClass(/aplayer-play/);
  await album.locator('.aplayer-list li').nth(2).click();
  await expect(album.locator('.aplayer-title')).toHaveText('Track 3');
  await expect(album.locator('.aplayer-title')).toHaveText('Track 1', { timeout: 6000 });
});

test('an unreadable Web Audio source can still play as native media', async ({ page }) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  // The other host serves valid WAV data without CORS headers. Use a real HTTP
  // response because some engines load native media outside Playwright routing.
  await page.evaluate(() => {
    const p = window.player;
    const url = new URL('/native-fallback.wav', location.href);
    url.hostname = 'localhost';
    p.list.audios[0].url = url.href;
    p.list.switch(0);
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => {
    const p = window.player;
    return (
      p.list.index === 0 &&
      p.audio.currentTime > 0.1 &&
      p.audio.currentSrc.endsWith('/native-fallback.wav')
    );
  });
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
});

test('changing loop mode replaces a prepared successor and stops at the end of the album', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  const second = page.waitForResponse((r) => r.url().endsWith('track-1.wav'));
  await album.locator('.aplayer-button').click();
  await second;
  const loop = album.locator('.aplayer-icon-loop');
  await loop.click(); // all → one
  await page.waitForTimeout(2300);
  await expect(album.locator('.aplayer-title')).toHaveText('Track 1');
  await loop.click(); // one → none
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
  await expect(album.locator('.aplayer-button')).toHaveClass(/aplayer-play/);
  await expect(album.locator('.aplayer-title')).toHaveText('Track 1');
});

test('classic script exposes a constructor and native playback is the default', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  const native = await page.evaluate(() => {
    const Player = window.APlayer;
    const p = new Player({
      container: document.querySelector<HTMLElement>('#player')!,
      audio: [],
      preload: 'none',
    });
    p.list.add([{ name: 'First', url: '/untouched.wav' }]);
    const isNative = p.audio instanceof HTMLAudioElement;
    p.destroy();
    return isNative;
  });
  expect(native).toBe(true);
});

test('switching to a custom source hands the native element to its handler', async ({ page }) => {
  await testAlbum(page);
  const result = await page.evaluate(() => {
    const p = window.player;
    const clock = p.audio;
    let native = false;
    p.options.customAudioType = {
      custom: (audio: HTMLAudioElement) => {
        native = audio instanceof HTMLAudioElement;
      },
    };
    p.list.add([{ name: 'Custom', url: '/test', type: 'custom' }]);
    p.list.switch(3);
    p.list.switch(0);
    const restored = p.audio === clock;
    p.destroy();
    return { native, restored };
  });
  expect(result).toEqual({ native: true, restored: true });
});

test('shuffle advances in its prepared order and stops after its final track', async ({ page }) => {
  const album = await testAlbum(page, [rate, rate, rate]);
  await page.evaluate(() => {
    const p = window.player;
    p.options.order = 'random';
    p.options.loop = 'none';
    p.randomOrder = [2, 0, 1];
    p.list.switch(2);
    const sequence: number[] = [];
    p.on('listswitch', ({ index }: { index: number }) => sequence.push(index));
    Object.assign(window, { sequence });
  });
  await album.locator('.aplayer-button').press('Enter');
  await expect(album.locator('.aplayer-button')).toHaveAccessibleName('Pause');
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
  await expect(album.locator('.aplayer-button')).toHaveAccessibleName('Play');
  expect(await page.evaluate(() => window.sequence)).toEqual([0, 1, 2]);
});

test('a long track defers its successor until the final window and retries a transient failure', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 40, rate * 2]);
  let loads = 0;
  await page.route('**/test-album/track-1.wav', (route) => {
    loads++;
    return loads === 1 ? route.fulfill({ status: 503 }) : route.fallback();
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.2);
  expect(loads).toBe(0);
  await page.evaluate(() => window.player.seek(37));
  await expect.poll(() => loads).toBe(2);
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
  expect(loads).toBe(2);
});

test('a paused player and a backward seek do not preload a stale successor', async ({ page }) => {
  const album = await testAlbum(page, [rate * 32, rate]);
  let loads = 0;
  page.on('request', (req) => {
    if (req.url().endsWith('track-1.wav')) loads++;
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0);
  await page.evaluate(() => {
    window.player.seek(1.8);
    window.player.seek(0);
    window.player.pause();
  });
  await page.waitForTimeout(2400);
  expect(loads).toBe(0);
  await page.evaluate(() => window.player.play());
  await expect.poll(() => loads, { timeout: 5000 }).toBe(1);
});

test('slow foreground fetch streams natively, emits one event per gesture and prepares its successor', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate, rate]);
  await page.evaluate(() => {
    const p = window.player;
    p.list.audios[0]!.url = '/native-fallback.wav';
    p.list.switch(0);
    const original = window.fetch;
    window.fetch = (input, init) =>
      String(input).endsWith('/native-fallback.wav')
        ? new Promise((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            }),
          )
        : original(input, init);
  });
  await page.evaluate(() => {
    window.gestures = [];
    window.player.on('play', () => window.gestures.push('play'));
    window.player.on('pause', () => window.gestures.push('pause'));
  });
  const prepared = page.waitForRequest((r) => r.url().endsWith('track-1.wav'));
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(
    () => window.player.list.index === 0 && window.player.audio.currentTime > 0.05,
    undefined,
    { timeout: 9000 },
  );
  await prepared;
  await page.evaluate(() => window.player.pause());
  await expect.poll(() => page.evaluate(() => window.gestures)).toEqual(['play', 'pause']);
  await page.evaluate(() => window.player.play());
  await page.waitForFunction(
    () => window.player.list.index === 0 && window.player.audio.currentTime > 0.25,
  );
  expect(await page.evaluate(() => window.gestures)).toEqual(['play', 'pause', 'play']);
});

test('a progressing cold download keeps sample-accurate playback past four seconds', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (!String(input).endsWith('track-0.wav')) return response;
      const bytes = new Uint8Array(await response.arrayBuffer());
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 44));
            setTimeout(() => controller.enqueue(bytes.subarray(44, 1024)), 2400);
            setTimeout(() => {
              controller.enqueue(bytes.subarray(1024));
              controller.close();
            }, 5100);
          },
        }),
      );
    };
  });
  await album.locator('.aplayer-button').click();
  // The Web Audio transport keeps the configured relative URL. Native fallback
  // resolves it to an absolute URL and cannot read this route in every browser.
  await page.waitForFunction(() => window.player.audio.currentTime > 0.05, undefined, {
    timeout: 10000,
  });
  expect(await page.evaluate(() => window.player.audio.currentSrc)).toBe('/test-album/track-0.wav');
});

test('a track starts playing progressively before the full file finishes downloading', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 4, rate]);
  await page.evaluate(() => {
    let fetches = 0;
    let bodyCompleted = false;
    Object.assign(window, {
      getStreamStats: () => ({ fetches, bodyCompleted }),
    });
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (!String(input).endsWith('track-0.wav')) return response;
      fetches++;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const firstHalf = 44 + 44100; // 0.5 seconds of 16-bit mono WAV
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, firstHalf));
            setTimeout(() => {
              bodyCompleted = true;
              controller.enqueue(bytes.subarray(firstHalf));
              controller.close();
            }, 6000);
          },
        }),
        { headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(bytes.byteLength) } },
      );
    };
  });
  await album.locator('.aplayer-button').click();
  // Playback must begin well before the second chunk arrives at 6000 ms.
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1, undefined, {
    timeout: 4500,
  });
  const stats = await page.evaluate(() => ({
    ...(window as Window & { getStreamStats?: () => { fetches: number; bodyCompleted: boolean } })
      .getStreamStats!(),
    src: window.player.audio.currentSrc,
    duration: window.player.duration,
  }));
  expect(stats.fetches).toBe(1);
  expect(stats.bodyCompleted).toBe(false);
  expect(stats.src).toBe('/test-album/track-0.wav');
  expect(Math.round(stats.duration)).toBe(4);
});

test('pausing keeps a preloaded successor without redownloading it', async ({ page }) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  let nextLoads = 0;
  page.on('request', (req) => {
    if (req.url().endsWith('track-1.wav')) nextLoads++;
  });
  await album.locator('.aplayer-button').click();
  await expect.poll(() => nextLoads).toBe(1);
  await page.evaluate(() => window.player.pause());
  await page.waitForTimeout(200);
  await page.evaluate(() => window.player.play());
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2', { timeout: 5000 });
  expect(nextLoads).toBe(1);
});

test('compressed FLAC tracks stream progressively through WebCodecs AudioDecoder', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'WebCodecs FLAC verification targets Chromium');
  await page.goto('/');
  const supported = await page.evaluate(async () => {
    if (typeof AudioDecoder !== 'function') return false;
    const header = new Uint8Array(42);
    header.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34], 0);
    const v = new DataView(header.buffer, 8, 34);
    v.setUint16(0, 192, false);
    v.setUint16(2, 192, false);
    header[18] = (44100 >> 12) & 0xff;
    header[19] = (44100 >> 4) & 0xff;
    header[20] = (44100 & 0x0f) << 4;
    header[21] = 0xf0;
    const res = await AudioDecoder.isConfigSupported({
      codec: 'flac',
      sampleRate: 44100,
      numberOfChannels: 1,
      description: header,
    });
    return !!res.supported;
  });
  test.skip(!supported, 'WebCodecs FLAC decoder not available in this build');

  const { flacCrc8, flacCrc16 } = await import('../src/core/streaming/flac-demuxer.ts');
  const buildFlac = (frameCount: number, value: number) => {
    const blockSize = 192;
    const totalSamples = frameCount * blockSize;
    const header = new Uint8Array(42);
    header.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34], 0);
    const hv = new DataView(header.buffer, 8, 34);
    hv.setUint16(0, blockSize, false);
    hv.setUint16(2, blockSize, false);
    header[18] = (44100 >> 12) & 0xff;
    header[19] = (44100 >> 4) & 0xff;
    header[20] = (44100 & 0x0f) << 4;
    header[21] = 0xf0 | Math.floor(totalSamples / 0x100000000);
    hv.setUint32(14, totalSamples >>> 0, false);

    const encodeUtf8 = (n: number): number[] => {
      if (n < 0x80) return [n];
      if (n < 0x800) return [0xc0 | (n >> 6), 0x80 | (n & 0x3f)];
      return [0xe0 | (n >> 12), 0x80 | ((n >> 6) & 0x3f), 0x80 | (n & 0x3f)];
    };

    const chunks: Uint8Array[] = [header];
    for (let idx = 0; idx < frameCount; idx++) {
      const raw = [0xff, 0xf8, (1 << 4) | 9, 4 << 1, ...encodeUtf8(idx)];
      raw.push(flacCrc8(Uint8Array.from(raw), 0, raw.length));
      raw.push(0x00, (value >> 8) & 0xff, value & 0xff);
      const body = Uint8Array.from(raw);
      const crc16 = flacCrc16(body, 0, body.length);
      const full = new Uint8Array(body.length + 2);
      full.set(body, 0);
      full[body.length] = (crc16 >> 8) & 0xff;
      full[body.length + 1] = crc16 & 0xff;
      chunks.push(full);
    }
    const out = Buffer.concat(chunks);
    return out;
  };

  // ~0.52s each (120 * 192 = 23040 samples @ 44100 Hz)
  await page.route('**/test-flac/track-0.flac', (route) =>
    route.fulfill({ body: buildFlac(120, 400), contentType: 'audio/flac' }),
  );
  await page.route('**/test-flac/track-1.flac', (route) =>
    route.fulfill({ body: buildFlac(120, -400), contentType: 'audio/flac' }),
  );

  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      preload: 'none',
      audio: [
        { name: 'FLAC 1', url: '/test-flac/track-0.flac' },
        { name: 'FLAC 2', url: '/test-flac/track-1.flac' },
      ],
    });
    Object.assign(window, { player });
  });

  const root = page.locator('#player');
  await root.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.05);
  expect(await page.evaluate(() => window.player.audio.currentSrc)).toBe('/test-flac/track-0.flac');
  await expect(root.locator('.aplayer-title')).toHaveText('FLAC 2', { timeout: 5000 });
  expect(await page.evaluate(() => window.player.audio.currentSrc)).toBe('/test-flac/track-1.flac');
});

test('the MP3 decoder delay is measured per engine', async ({ page, browserName }) => {
  await page.goto('/');
  const { build } = await import('tsdown');
  const { bundles } = await build({
    entry: [fileURLToPath(new URL('../src/core/streaming/mp3-decoder-delay.ts', import.meta.url))],
    format: 'iife',
    globalName: 'mp3Delay',
    write: false,
    dts: false,
    clean: false,
    config: false,
    logLevel: 'silent',
  });
  const chunk = bundles[0]!.chunks.find((c) => c.type === 'chunk')!;
  await page.addScriptTag({ content: chunk.code });
  const delay = await page.evaluate(() =>
    typeof AudioDecoder === 'function'
      ? (
          window as Window & { mp3Delay: { mp3DecoderDelay(): Promise<number> } }
        ).mp3Delay.mp3DecoderDelay()
      : null,
  );
  test.skip(delay === null, 'WebCodecs is unavailable');
  // FFmpeg- and GStreamer-based decoders (Chromium, Firefox, WebKit on Linux) emit the
  // 529-sample synthesis delay; Apple's decoder (WebKit on macOS) removes it.
  expect(delay).toBe(browserName === 'webkit' && process.platform === 'darwin' ? 0 : 529);
});

for (const server of [
  { name: 'advertises Range', advertise: true, honor: true },
  // Common on CDNs (NetEase's included): a plain GET omits Accept-Ranges, Range still works.
  { name: 'serves Range without advertising it', advertise: false, honor: true },
  { name: 'ignores Range', advertise: false, honor: false },
]) {
  test(`a dropped connection mid-track resumes from the exact byte when the server ${server.name}`, async ({
    page,
  }) => {
    const album = await testAlbum(page, [rate * 2, rate * 2]);
    await page.evaluate(({ advertise, honor }) => {
      const ranges: string[] = [];
      let calls = 0;
      const original = window.fetch;
      window.fetch = async (input, init) => {
        if (!String(input).endsWith('track-0.wav')) return original(input, init);
        const range = new Headers(init?.headers).get('range');
        const bytes = new Uint8Array(await (await original(input)).arrayBuffer());
        const call = calls++;
        if (call === 0) {
          // Half a second of audio, then the connection drops (honoring initial Range if supported).
          const headers: Record<string, string> = {
            'Content-Type': 'audio/wav',
          };
          if (advertise) headers['Accept-Ranges'] = 'bytes';
          const status = honor && range ? 206 : 200;
          if (status === 206) {
            headers['Content-Range'] = `bytes 0-${bytes.length - 1}/${bytes.length}`;
          } else {
            headers['Content-Length'] = String(bytes.length);
          }
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 44 + 44100));
                setTimeout(() => controller.error(new TypeError('network error')), 300);
              },
            }),
            { status, headers },
          );
        }
        if (range) {
          ranges.push(range);
          const match = /bytes=(\d+)-(\d*)/.exec(range)!;
          const start = Number(match[1]);
          const end = match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
          if (honor) {
            return new Response(bytes.subarray(start, end + 1), {
              status: 206,
              headers: {
                'Content-Type': 'audio/wav',
                'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
              },
            });
          }
          return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
        }
        return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
      };
      const times: number[] = [];
      window.player.on('playing', () => times.length || times.push(performance.now()));
      window.player.on('listswitch', () => times.push(performance.now()));
      Object.assign(window, { ranges, times });
    }, server);
    await album.locator('.aplayer-button').click();
    await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
    const { ranges, played } = await page.evaluate(() => {
      const { ranges, times } = window;
      return { ranges, played: (times.at(-1)! - times[0]!) / 1000 };
    });
    if (server.honor) {
      expect(ranges).toEqual([`bytes=${44 + 44100}-${44 + rate * 2 * 2 - 1}`]);
    } else {
      // A server that returned 200 to the initial bounded Range is already known to ignore ranges.
      expect(ranges).toEqual([]);
    }
    // The whole two-second track played; before, it ended where the connection dropped.
    expect(played).toBeGreaterThan(1.8);
  });
}

test('a successor that fails after joining the queue plays what it has, then continues natively', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await page.evaluate(() => {
    const p = window.player;
    // The test server serves this file natively with Range support.
    p.list.audios[1]!.url = '/native-fallback.wav';
    let calls = 0;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/native-fallback.wav')) return original(input, init);
      if (calls++ > 0) throw new TypeError('offline');
      const bytes = new Uint8Array(await (await original(input)).arrayBuffer());
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 44 + 0.75 * 88200));
            setTimeout(() => controller.error(new TypeError('network error')), 200);
          },
        }),
        { headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes' } },
      );
    };
    p.on('playing', () => {
      // Only the media element resolves the configured relative URL to an absolute one.
      if (p.list.index === 1 && p.audio.currentSrc.startsWith('http')) {
        Object.assign(window, { nativeFrom: p.audio.currentTime });
      }
    });
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => 'nativeFrom' in window, undefined, { timeout: 15000 });
  const nativeFrom = await page.evaluate(() => window.nativeFrom!);
  // It picks up where the queued audio ran out instead of stalling or restarting.
  expect(nativeFrom).toBeGreaterThan(0.6);
  expect(nativeFrom).toBeLessThan(1.2);
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
});

test('a position set before the first play is where playback starts', async ({ page }) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await page.evaluate(() => {
    const times: number[] = [];
    window.player.on('playing', () => times.length || times.push(performance.now()));
    window.player.on('listswitch', () => times.push(performance.now()));
    Object.assign(window, { times });
    window.player.audio.currentTime = 1.2;
  });
  await album.locator('.aplayer-button').click();
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2');
  const played = await page.evaluate(() => {
    const { times } = window;
    return (times.at(-1)! - times[0]!) / 1000;
  });
  // 0.8 s remain; before, the whole two-second track played under a clock reading 1.2 s.
  expect(played).toBeLessThan(1.5);
});

test('seeking to the exact end of a playing track advances instead of hanging', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  await page.evaluate(() => window.player.seek(window.player.duration));
  await expect(album.locator('.aplayer-title')).toHaveText('Track 2', { timeout: 5000 });
});

test('a seek whose stream fails before filling the start buffer hands off natively', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await page.evaluate(() => {
    const p = window.player;
    p.list.audios[0]!.url = '/native-fallback.wav';
    p.list.switch(0);
    let rangeCalls = 0;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/native-fallback.wav')) return original(input, init);
      const range = new Headers(init?.headers).get('range');
      const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
      if (!range || start === 0) {
        // Deliver only the leading 0.5 s on the initial request so seek(1.0) hits an uncached Range fetch.
        const bytes = new Uint8Array(await (await original(input)).arrayBuffer());
        const head = 44 + Math.floor(0.5 * 88200);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.subarray(0, head));
            },
          }),
          {
            status: range ? 206 : 200,
            headers: {
              'Content-Type': 'audio/wav',
              'Accept-Ranges': 'bytes',
              ...(range
                ? { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` }
                : { 'Content-Length': String(bytes.length) }),
            },
          },
        );
      }
      if (rangeCalls++ > 0) throw new TypeError('offline');
      const bytes = new Uint8Array(await (await original(input)).arrayBuffer());
      // Deliver only 0.1 s (< 0.25 s START_BUFFER_SECONDS) and drop the stream.
      const slice = bytes.subarray(start, Math.min(bytes.length, start + Math.floor(0.1 * 88200)));
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            setTimeout(() => controller.error(new TypeError('network error')), 100);
          },
        }),
        {
          status: 206,
          headers: {
            'Content-Type': 'audio/wav',
            'Content-Range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
          },
        },
      );
    };
    p.on('playing', () => {
      if (p.list.index === 0 && p.audio.currentSrc.startsWith('http')) {
        Object.assign(window, { nativeFrom: p.audio.currentTime });
      }
    });
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  await page.evaluate(() => window.player.seek(1.0));
  await page.waitForFunction(() => 'nativeFrom' in window, undefined, { timeout: 15000 });
  const nativeFrom = await page.evaluate(() => window.nativeFrom!);
  expect(nativeFrom).toBeGreaterThan(0.8);
  expect(nativeFrom).toBeLessThan(1.4);
});

test('a position set before play is respected when a track is already known to be native-only', async ({
  page,
}) => {
  const album = await testAlbum(page, [rate * 2, rate * 2]);
  await page.evaluate(() => {
    const p = window.player;
    const url = new URL('/native-fallback.wav', location.href);
    url.hostname = 'localhost';
    p.list.audios[0]!.url = url.href;
    p.list.switch(0);
  });
  // First play marks the cross-origin URL as native-only.
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  // Switch away and back, then set currentTime before playing again.
  await page.evaluate(() => {
    const p = window.player;
    p.pause();
    p.list.switch(1);
    p.list.switch(0);
    p.audio.currentTime = 1.2;
    p.on('playing', () => {
      if (p.list.index === 0) Object.assign(window, { nativeFrom: p.audio.currentTime });
    });
  });
  await album.locator('.aplayer-button').click();
  await page.waitForFunction(() => 'nativeFrom' in window, undefined, { timeout: 10000 });
  const nativeFrom = await page.evaluate(() => window.nativeFrom!);
  expect(nativeFrom).toBeGreaterThan(1.0);
});

test('LAME MP3 tracks stream gaplessly through WebCodecs AudioDecoder', async ({ page }) => {
  await page.goto('/');
  const supported = await page.evaluate(async () => {
    if (typeof AudioDecoder !== 'function') return false;
    const res = await AudioDecoder.isConfigSupported({
      codec: 'mp3',
      sampleRate: 44100,
      numberOfChannels: 1,
    });
    return !!res.supported;
  });
  test.skip(!supported, 'WebCodecs MP3 decoder not available');

  const buildLameMp3 = (audioFrames: number, delay: number, padding: number) => {
    const frameLen = 417; // MPEG-1 Layer III mono 44.1 kHz 128 kbps
    const xing = new Uint8Array(frameLen);
    xing.set([0xff, 0xfb, 0x90, 0xc0]);
    const off = 21;
    xing.set([0x58, 0x69, 0x6e, 0x67], off); // 'Xing'
    const view = new DataView(xing.buffer);
    view.setUint32(off + 4, 0x03, false); // frames + bytes
    view.setUint32(off + 8, audioFrames, false);
    view.setUint32(off + 12, audioFrames * frameLen, false);
    const lameOff = off + 16;
    xing.set([0x4c, 0x41, 0x4d, 0x45, 0x33, 0x2e, 0x31, 0x30, 0x30], lameOff);
    xing[lameOff + 21] = (delay >> 4) & 0xff;
    xing[lameOff + 22] = ((delay & 0x0f) << 4) | ((padding >> 8) & 0x0f);
    xing[lameOff + 23] = padding & 0xff;

    const audio = new Uint8Array(frameLen);
    audio.set([0xff, 0xfb, 0x90, 0xc0]);
    const out = new Uint8Array((1 + audioFrames) * frameLen);
    out.set(xing, 0);
    for (let i = 0; i < audioFrames; i++) out.set(audio, (1 + i) * frameLen);
    return Buffer.from(out);
  };

  // 25 frames @ 1152 samples minus 576 delay and 1100 padding = 27124 samples (~0.615 s)
  const mp3 = buildLameMp3(25, 576, 1100);
  await page.route('**/test-mp3/track-0.mp3', (route) =>
    route.fulfill({ body: mp3, contentType: 'audio/mpeg' }),
  );
  await page.route('**/test-mp3/track-1.mp3', (route) =>
    route.fulfill({ body: mp3, contentType: 'audio/mpeg' }),
  );

  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      preload: 'none',
      audio: [
        { name: 'MP3 1', url: '/test-mp3/track-0.mp3' },
        { name: 'MP3 2', url: '/test-mp3/track-1.mp3' },
      ],
    });
    Object.assign(window, { player });
  });

  const root = page.locator('#player');
  await root.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.05);
  expect(await page.evaluate(() => window.player.audio.currentSrc)).toBe('/test-mp3/track-0.mp3');
  await expect(root.locator('.aplayer-title')).toHaveText('MP3 2', { timeout: 5000 });
  expect(await page.evaluate(() => window.player.audio.currentSrc)).toBe('/test-mp3/track-1.mp3');
});

test('seeking after the next track preloaded still plays the next track without stalling', async ({
  page,
}) => {
  // 10 s track > HIGH_WATER_SECONDS (6 s) and < PRELOAD_SECONDS (30 s): track 2 preloads
  // while track 1 is still streaming (not yet endedInWorklet). Seeking track 1 bumps the
  // worklet minTrackId; track 2 must receive a fresh trackId when attached so the worklet
  // does not drop its frames and stall at 00:00.
  const longTrack = wav(0, rate * 10);
  const nextTrack = wav(rate * 10, rate * 3);
  let nextRequests = 0;

  await page.route('**/seek-preload/track-0.wav', (route) => {
    const range = route.request().headers().range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m?.[2] ? Number(m[2]) : longTrack.byteLength - 1;
      const slice = longTrack.subarray(start, end + 1);
      return route.fulfill({
        status: 206,
        body: slice,
        headers: {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${longTrack.byteLength}`,
          'content-length': String(slice.byteLength),
        },
      });
    }
    return route.fulfill({
      body: longTrack,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(longTrack.byteLength),
      },
    });
  });
  await page.route('**/seek-preload/track-1.wav', (route) => {
    nextRequests++;
    return route.fulfill({
      body: nextTrack,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(nextTrack.byteLength),
      },
    });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      preload: 'none',
      audio: [
        { name: 'Long 1', url: '/seek-preload/track-0.wav' },
        { name: 'Next 2', url: '/seek-preload/track-1.wav' },
      ],
    });
    Object.assign(window, { player });
  });

  const root = page.locator('#player');
  await root.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.2);
  // Wait for track 2 preload to be requested while track 1 is still mid-stream.
  await expect.poll(() => nextRequests, { timeout: 5000 }).toBe(1);
  await page.waitForTimeout(300);

  // Seek track 1 close to the end — this bumps worklet minTrackId while track 2 is preloaded.
  await page.evaluate(() => window.player.seek(9.3));

  // Track 2 must take over and actually advance (not stall at 00:00).
  await expect(root.locator('.aplayer-title')).toHaveText('Next 2', { timeout: 5000 });
  await page.waitForFunction(() => window.player.audio.currentTime > 0.5, undefined, {
    timeout: 5000,
  });
  expect(nextRequests).toBe(1);
});

test('native playback advances and continues playing the next track at EOF', async ({ page }) => {
  const first = wav(0, Math.round(rate * 0.4));
  const second = wav(0, rate * 2);
  await page.route('**/native-eof/1.wav', (route) =>
    route.fulfill({ body: first, contentType: 'audio/wav' }),
  );
  await page.route('**/native-eof/2.wav', (route) =>
    route.fulfill({ body: second, contentType: 'audio/wav' }),
  );
  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [
        { name: 'Native 1', url: '/native-eof/1.wav' },
        { name: 'Native 2', url: '/native-eof/2.wav' },
      ],
    });
    Object.assign(window, { player });
  });

  const root = page.locator('#player');
  await root.locator('.aplayer-button').click();
  await expect(root.locator('.aplayer-title')).toHaveText('Native 2', { timeout: 5000 });
  await page.waitForFunction(
    () => !window.player.paused && window.player.audio.currentTime > 0.1,
    undefined,
    { timeout: 5000 },
  );
});

test('a range-capable track caches raw bytes to fill buffered progress and seeks locally without extra fetches', async ({
  page,
}) => {
  const longTrack = wav(0, rate * 10);
  let trackRequests = 0;

  await page.route('**/cached-seek/track-0.wav', (route) => {
    trackRequests++;
    return route.fulfill({
      body: longTrack,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(longTrack.byteLength),
      },
    });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      loop: 'none',
      preload: 'none',
      audio: [{ name: 'Cached 10s', url: '/cached-seek/track-0.wav' }],
    });
    Object.assign(window, { player });
  });

  const root = page.locator('#player');
  await root.locator('.aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  // The full compressed file finishes downloading in the background past the 6 s decode window.
  await page.waitForFunction(
    () => window.player.audio.buffered.length > 0 && window.player.audio.buffered.end(0) >= 9.9,
    undefined,
    { timeout: 5000 },
  );
  expect(trackRequests).toBe(1);

  // Seek forward and backward inside the cached track — zero additional CDN requests.
  await page.evaluate(() => window.player.seek(6));
  await page.waitForFunction(() => window.player.audio.currentTime > 6.1, undefined, {
    timeout: 5000,
  });
  await page.evaluate(() => window.player.seek(2));
  await page.waitForFunction(
    () => window.player.audio.currentTime > 2.1 && window.player.audio.currentTime < 4,
    undefined,
    { timeout: 5000 },
  );
  expect(trackRequests).toBe(1);
  // Buffered bar stays at full duration across local seeks.
  const bufferedEnd = await page.evaluate(() => window.player.audio.buffered.end(0));
  expect(bufferedEnd).toBeGreaterThanOrEqual(9.9);
});

test('cached seek does not emit spurious waiting or flip mediaSession to paused, and public seek works before metadata', async ({
  page,
}) => {
  const longTrack = wav(0, rate * 6);
  await page.route('**/smooth-seek/track-0.wav', (route) =>
    route.fulfill({
      body: longTrack,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(longTrack.byteLength),
      },
    }),
  );

  await page.goto('/');
  await page.evaluate(async () => {
    const states: string[] = [];
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        _state: 'none',
        get playbackState() {
          return this._state;
        },
        set playbackState(v: string) {
          this._state = v;
          states.push(v);
        },
        setPositionState() {},
        setActionHandler() {},
      },
    });
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      loop: 'none',
      preload: 'none',
      audio: [{ name: 'Smooth 6s', url: '/smooth-seek/track-0.wav' }],
    });
    // Public seek before metadata must not be clamped to 0.
    player.seek(1.5);
    Object.assign(window, { player, mediaStates: states });
  });

  const root = page.locator('#player');
  await page.evaluate(() => {
    const p = window.player;
    const playing = new Promise<number>((resolve) => {
      const off = p.on('playing', () => {
        off();
        resolve(p.audio.currentTime);
      });
    });
    Object.assign(window, { startTimeAtPlaying: playing });
  });
  await root.locator('.aplayer-button').click();
  const startTimeAtPlaying = await page.evaluate(
    () => (window as unknown as { startTimeAtPlaying: Promise<number> }).startTimeAtPlaying,
  );
  expect(startTimeAtPlaying).toBeGreaterThanOrEqual(1.45);
  expect(startTimeAtPlaying).toBeLessThan(2.5);
  await page.waitForFunction(
    () => window.player.audio.buffered.length > 0 && window.player.audio.buffered.end(0) >= 5.9,
    undefined,
    { timeout: 5000 },
  );

  const result = await page.evaluate(async () => {
    const p = window.player;
    const states = (window as unknown as { mediaStates: string[] }).mediaStates;
    let waitingCount = 0;
    p.on('waiting', () => {
      waitingCount++;
    });
    states.length = 0;
    p.seek(3.5);
    await new Promise((r) => setTimeout(r, 250));
    p.seek(1.0);
    await new Promise((r) => setTimeout(r, 250));
    // Reentrant direct write to player.audio.currentTime inside `seeking` must not recurse
    // and its override must win in both audio clock and displayed time.
    const offOverride = p.on('seeking', () => {
      p.audio.currentTime = 4.0;
    });
    p.seek(2.0);
    offOverride();
    const overrideTime = p.audio.currentTime;
    const overrideLabel = p.template.ptime.textContent;
    return {
      waitingCount,
      states: [...states],
      time: p.audio.currentTime,
      overrideTime,
      overrideLabel,
      playbackState: navigator.mediaSession.playbackState,
    };
  });

  expect(result.waitingCount).toBe(0);
  expect(result.states).not.toContain('paused');
  expect(result.playbackState).toBe('playing');
  expect(result.overrideTime).toBeGreaterThanOrEqual(3.95);
  expect(result.overrideTime).toBeLessThan(4.5);
  expect(result.overrideLabel).toBe('00:04');
});

test('list.add preserves played shuffle prefix and progress drag ignores release after track switch', async ({
  page,
}) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      order: 'random',
      preload: 'none',
      audio: [
        { name: 'A', url: '/native-fallback.wav?a' },
        { name: 'B', url: '/native-fallback.wav?b' },
        { name: 'C', url: '/native-fallback.wav?c' },
      ],
    });
    player.randomOrder = [2, 0, 1];
    player.list.switch(0);
    player.list.add([
      { name: 'D', url: '/native-fallback.wav?d' },
      { name: 'E', url: '/native-fallback.wav?e' },
    ]);
    Object.assign(window, { player });
  });

  const order = await page.evaluate(() => window.player.randomOrder);
  expect(order.slice(0, 2)).toEqual([2, 0]);
  expect(order.slice(2).sort((a, b) => a - b)).toEqual([1, 3, 4]);

  // Simulate pointer drag starting on track 0, switching track mid-drag, then releasing.
  const sought = await page.evaluate(() => {
    const p = window.player;
    let seekCalled = 0;
    const origSeek = p.seek.bind(p);
    p.seek = (t: number) => {
      seekCalled++;
      return origSeek(t);
    };
    const bar = p.template.barWrap;
    bar.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, button: 0, isPrimary: true, clientX: 10 }),
    );
    p.list.switch(1);
    p.list.switch(0);
    seekCalled = 0;
    document.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 1, button: 0, isPrimary: true, clientX: 50 }),
    );
    return seekCalled;
  });
  expect(sought).toBe(0);
});

test('loop: one reuses the shared SongCache without fetching the track a second time', async ({
  page,
}) => {
  const shortTrack = wav(0, Math.round(rate * 0.8));
  let requests = 0;

  await page.route('**/loop-cache/track.wav', (route) => {
    requests++;
    return route.fulfill({
      body: shortTrack,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(shortTrack.byteLength),
      },
    });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      loop: 'one',
      preload: 'none',
      audio: [{ name: 'Loop One', url: '/loop-cache/track.wav' }],
    });
    let ended = 0;
    player.on('ended', () => {
      ended++;
    });
    Object.assign(window, { player, loopEnded: () => ended });
  });

  await page.locator('#player .aplayer-button').click();
  // Wait for two full loop iterations to prove the repeated preload/playback stayed in RAM.
  await page.waitForFunction(
    () => (window as unknown as { loopEnded: () => number }).loopEnded() >= 2,
    undefined,
    { timeout: 6000 },
  );
  expect(requests).toBe(1);
});

test('a seek commits the listener: the whole file caches once, gaps included, and later seeks fetch nothing', async ({
  page,
}) => {
  const seconds = 120;

  await page.goto('/');
  await page.evaluate(
    async ({ frames, sampleRate }) => {
      // Built in the page: passing a 10 MB array through evaluate() stalls slower CI runners.
      const file = new Uint8Array(44 + frames * 2);
      const view = new DataView(file.buffer);
      const ascii = (at: number, text: string) => {
        for (let i = 0; i < text.length; i++) file[at + i] = text.charCodeAt(i);
      };
      ascii(0, 'RIFF');
      view.setUint32(4, file.byteLength - 8, true);
      ascii(8, 'WAVEfmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      ascii(36, 'data');
      view.setUint32(40, frames * 2, true);
      file.fill(0x10, 44);
      const requests: string[] = [];
      const origFetch = window.fetch.bind(window);
      // A throttled Range-capable origin (64 KiB every 10 ms), so a forward seek leaves a real gap.
      window.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.includes('/fill-cache/track.wav')) return origFetch(input, init);
        const range = new Headers(init?.headers).get('Range');
        requests.push(range ?? 'full');
        const match = range ? /^bytes=(\d+)-(\d*)/.exec(range) : null;
        const start = match ? Number(match[1]) : 0;
        const rangeEnd = match?.[2]
          ? Math.min(file.byteLength - 1, Number(match[2]))
          : file.byteLength - 1;
        const limit = rangeEnd + 1;
        const signal = init?.signal;
        let offset = start;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (signal?.aborted) {
              controller.error(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            if (offset >= limit) {
              controller.close();
              return;
            }
            const end = Math.min(limit, offset + 64 * 1024);
            controller.enqueue(file.slice(offset, end));
            offset = end;
          },
        });
        const headers: Record<string, string> = {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-length': String(limit - start),
        };
        if (range) headers['content-range'] = `bytes ${start}-${rangeEnd}/${file.byteLength}`;
        return new Response(stream, { status: range ? 206 : 200, headers });
      };
      const url = '/aplayer.mjs';
      const { default: APlayer } = await import(url);
      const player = new APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless: { sampleRate },
        preload: 'none',
        audio: [{ name: 'Fill', url: '/fill-cache/track.wav' }],
      });
      Object.assign(window, { player, fillRequests: requests });
    },
    { frames: rate * seconds, sampleRate: rate },
  );
  type Win = {
    player: { audio: HTMLMediaElement; seek: (time: number) => void };
    fillRequests: string[];
  };
  const requests = () => page.evaluate(() => [...(window as unknown as Win).fillRequests]);

  await page.locator('#player .aplayer-button').click();
  await page.waitForFunction(() => (window as unknown as Win).player.audio.currentTime > 0.3);
  // Jump far past the cached prefix: filling must cover the skipped middle too.
  await page.evaluate(() => (window as unknown as Win).player.seek(90));
  // Before the gap closes, the progress bar must already show the second buffered segment.
  await page.waitForFunction(
    () => document.querySelectorAll('#player .aplayer-loaded').length >= 2,
    null,
    {
      timeout: 5000,
    },
  );
  await page.waitForFunction(
    (duration) => {
      const { buffered } = (window as unknown as Win).player.audio;
      return buffered.length === 1 && buffered.start(0) === 0 && buffered.end(0) >= duration - 0.05;
    },
    seconds,
    { timeout: 15000 },
  );
  // Once the gap fills, the bar collapses cleanly back to a single 100% range.
  await expect(page.locator('#player .aplayer-loaded')).toHaveCount(1);
  const afterFill = await requests();
  expect(
    afterFill.length,
    `a forward seek and its gap need separate requests: ${afterFill}`,
  ).toBeGreaterThan(1);
  expect(
    afterFill.every((r) => /^bytes=\d+-\d+$/.test(r)),
    `all requests use bounded closed byte ranges: ${afterFill}`,
  ).toBe(true);
  expect(new Set(afterFill).size, `no byte range is fetched twice: ${afterFill}`).toBe(
    afterFill.length,
  );
  for (const time of [5, 40, 100, 60]) {
    await page.evaluate((t) => (window as unknown as Win).player.seek(t), time);
    await page.waitForTimeout(150);
  }
  expect(await requests()).toEqual(afterFill);
});

test('active playback buffers about 30 s ahead of a file too large to cache whole and renders sparse segments', async ({
  page,
}) => {
  // Hi-res bitrate (96 kHz, 24-bit stereo): 180 s is ~104 MB (> 96 MiB = 75% of 128 MiB cache).
  const seconds = 180;
  const sampleRate = 96000;
  const bytesPerSecond = sampleRate * 6;

  // 6 GB devices get a 128 MiB cache (96 MiB fill cap), so this 104 MB file buffers 30 s ahead.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'deviceMemory', {
      configurable: true,
      get: () => 6,
    });
  });
  await page.goto('/');
  await page.evaluate(
    async ({ frames, sampleRate }) => {
      // Built in the page: a 104 MB array is too large to pass through evaluate().
      const file = new Uint8Array(44 + frames * 6);
      const view = new DataView(file.buffer);
      const ascii = (at: number, text: string) => {
        for (let i = 0; i < text.length; i++) file[at + i] = text.charCodeAt(i);
      };
      ascii(0, 'RIFF');
      view.setUint32(4, file.byteLength - 8, true);
      ascii(8, 'WAVEfmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 2, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 6, true);
      view.setUint16(32, 6, true);
      view.setUint16(34, 24, true);
      ascii(36, 'data');
      view.setUint32(40, frames * 6, true);
      file.fill(0x10, 44);
      const rangeRequests: string[] = [];
      let bytesServed = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.includes('/forward-buffer/track.wav')) return origFetch(input, init);
        const range = new Headers(init?.headers).get('Range');
        rangeRequests.push(range ?? 'full');
        const match = range ? /^bytes=(\d+)-(\d*)/.exec(range) : null;
        const start = match ? Number(match[1]) : 0;
        const rangeEnd = match?.[2]
          ? Math.min(file.byteLength - 1, Number(match[2]))
          : file.byteLength - 1;
        const limit = rangeEnd + 1;
        const signal = init?.signal;
        let offset = start;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (signal?.aborted) {
              controller.error(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            if (offset >= limit) {
              controller.close();
              return;
            }
            const end = Math.min(limit, offset + 64 * 1024);
            bytesServed += end - offset;
            controller.enqueue(file.slice(offset, end));
            offset = end;
          },
        });
        const headers: Record<string, string> = {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-length': String(limit - start),
        };
        if (range) headers['content-range'] = `bytes ${start}-${rangeEnd}/${file.byteLength}`;
        return new Response(stream, { status: range ? 206 : 200, headers });
      };
      const url = '/aplayer.mjs';
      const { default: APlayer } = await import(url);
      const player = new APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless: true,
        preload: 'none',
        audio: [{ name: 'Forward', url: '/forward-buffer/track.wav' }],
      });
      Object.assign(window, {
        player,
        getForwardStats: () => ({ rangeRequests: [...rangeRequests], bytesServed }),
      });
    },
    { frames: sampleRate * seconds, sampleRate },
  );
  type Cache = { contiguousEnd: (key: string, from: number) => number };
  type Win = {
    player: {
      audio: HTMLMediaElement;
      seek: (time: number) => void;
      albumAudio: { songCache: Cache; current?: { stream?: { url: string } } };
    };
  };
  // Seconds of audio the player holds in its byte cache, contiguous from the playback position.
  const cachedAhead = () =>
    page.evaluate((bps) => {
      const { player } = window as unknown as Win;
      const key = player.albumAudio.current?.stream?.url;
      if (!key) return 0;
      const playing = player.audio.currentTime;
      const end = player.albumAudio.songCache.contiguousEnd(key, 44 + Math.floor(playing * bps));
      return (end - 44) / bps - playing;
    }, bytesPerSecond);

  await page.locator('#player .aplayer-button').click();
  await page.waitForFunction(() => (window as unknown as Win).player.audio.currentTime > 0.3);
  await expect.poll(cachedAhead, { timeout: 10000 }).toBeGreaterThan(28);
  await page.waitForTimeout(800);
  expect(
    await cachedAhead(),
    'the forward buffer is bounded instead of fetching the whole file',
  ).toBeLessThan(48);

  // Seeking past the initial 30 s buffer fetches ~30 s at the new spot and shows both segments.
  await page.evaluate(() => (window as unknown as Win).player.seek(100));
  await expect.poll(cachedAhead, { timeout: 10000 }).toBeGreaterThan(28);
  await page.waitForTimeout(800);
  expect(await cachedAhead(), 'the forward buffer after seek stays bounded').toBeLessThan(48);
  const loadedSegments = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('#player .aplayer-loaded')].map((el) => ({
      left: Number.parseFloat(el.style.left || '0'),
      width: Number.parseFloat(el.style.width || '0'),
    })),
  );
  expect(loadedSegments.length).toBe(2);
  expect(loadedSegments[0].left).toBe(0);
  expect(loadedSegments[1].left).toBeGreaterThan(50);
  expect(loadedSegments[1].width).toBeGreaterThan(15);
  // All wire requests used closed aligned ranges and never over-fetched the 104 MB file.
  const stats = await page.evaluate(() =>
    (
      window as unknown as {
        getForwardStats: () => { rangeRequests: string[]; bytesServed: number };
      }
    ).getForwardStats(),
  );
  expect(stats.rangeRequests.every((r) => /^bytes=\d+-\d+$/.test(r))).toBe(true);
  expect(stats.bytesServed).toBeLessThan(56 * 1024 * 1024);
});

test('Cache API disk cache reuses chunks across fresh players / reloads and new signed URLs, and invalidates on ETag change', async ({
  page,
  browserName,
}) => {
  const seconds = 60;
  let initialized = false;
  const mountAndPlay = async (
    token: string,
    etag: string,
    options: { minFileBytes: number; commitSeek?: boolean },
  ) => {
    // Playwright's ephemeral WebKit context clears Cache API on full navigation (like Private
    // Browsing), so on WebKit we destroy the player and mount a fresh one with a brand-new
    // SongCache and ChunkDiskCache on the same document; Chromium/Firefox do a full page reload.
    if (!initialized || browserName !== 'webkit') {
      await page.goto('/');
      initialized = true;
    } else {
      await page.evaluate(() => {
        (window as unknown as { player?: { destroy: () => void } }).player?.destroy();
        const host = document.querySelector<HTMLElement>('#player');
        if (host) host.innerHTML = '';
      });
    }
    await page.evaluate(
      async ({ frames, sampleRate, token, etag, minFileBytes }) => {
        const file = new Uint8Array(44 + frames * 2);
        const view = new DataView(file.buffer);
        const ascii = (at: number, text: string) => {
          for (let i = 0; i < text.length; i++) file[at + i] = text.charCodeAt(i);
        };
        ascii(0, 'RIFF');
        view.setUint32(4, file.byteLength - 8, true);
        ascii(8, 'WAVEfmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        ascii(36, 'data');
        view.setUint32(40, frames * 2, true);
        file.fill(0x10, 44);
        const requests: string[] = [];
        const origFetch =
          (window as unknown as { __diskOrigFetch?: typeof window.fetch }).__diskOrigFetch ??
          window.fetch.bind(window);
        (window as unknown as { __diskOrigFetch?: typeof window.fetch }).__diskOrigFetch =
          origFetch;
        window.fetch = async (input, init) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (!url.includes('/disk-cache/track.wav')) return origFetch(input, init);
          const range = new Headers(init?.headers).get('Range');
          requests.push(range ?? 'full');
          const match = range ? /^bytes=(\d+)-(\d*)/.exec(range) : null;
          const start = match ? Number(match[1]) : 0;
          const rangeEnd = match?.[2]
            ? Math.min(file.byteLength - 1, Number(match[2]))
            : file.byteLength - 1;
          const slice = file.subarray(start, rangeEnd + 1);
          const headers: Record<string, string> = {
            'content-type': 'audio/wav',
            'accept-ranges': 'bytes',
            'content-length': String(slice.byteLength),
            etag,
          };
          if (range) headers['content-range'] = `bytes ${start}-${rangeEnd}/${file.byteLength}`;
          return new Response(slice, { status: range ? 206 : 200, headers });
        };
        const url = '/aplayer.mjs';
        const { default: APlayer } = await import(url);
        const player = new APlayer({
          container: document.querySelector<HTMLElement>('#player')!,
          // Pass an explicit options object so each mount builds a fresh ChunkDiskCache and
          // genuinely reloads persisted chunks from window.caches rather than memory.
          gapless: { sampleRate, diskCache: { minFileBytes } },
          preload: 'none',
          audio: [{ name: 'Disk', url: `/disk-cache/track.wav?token=${token}` }],
        });
        Object.assign(window, { player, diskRequests: requests });
      },
      { frames: rate * seconds, sampleRate: rate, token, etag, minFileBytes: options.minFileBytes },
    );
    await page.locator('#player .aplayer-button').click();
    await page.waitForFunction(
      (duration) => {
        const { buffered } = (window as unknown as { player: { audio: HTMLMediaElement } }).player
          .audio;
        return (
          buffered.length === 1 && buffered.start(0) === 0 && buffered.end(0) >= duration - 0.1
        );
      },
      seconds,
      { timeout: 15000 },
    );
    if (options.commitSeek) {
      // Seeking commits L2 disk persistence and backfills all cached canonical chunks.
      await page.evaluate(() =>
        (window as unknown as { player: { seek: (t: number) => void } }).player.seek(20),
      );
    }
    // Wait for pending chunk writes to complete before reloading/remounting.
    const entryCount = await page.evaluate(async () => {
      const p = (
        window as unknown as {
          player: {
            albumAudio?: { diskCache?: { flush: () => Promise<void>; entryCount: number } };
          };
        }
      ).player;
      await p.albumAudio?.diskCache?.flush();
      return p.albumAudio?.diskCache?.entryCount ?? 0;
    });
    const requests = await page.evaluate(() => [
      ...(window as unknown as { diskRequests: string[] }).diskRequests,
    ]);
    return { requests, entryCount };
  };

  // Pass 0: a brief play (< 10 s, no seek) leaves 0 chunks on disk (prevents accidental-click churn).
  const briefRun = await mountAndPlay('sig-0', '"disk-etag-v1"', {
    minFileBytes: 4 * 1024 * 1024,
    commitSeek: false,
  });
  expect(briefRun.entryCount).toBe(0);

  // Pass 1: once engaged (seek / >10 s), all chunks persist to Cache API (~5.3 MB -> 3 chunks).
  const firstRun = await mountAndPlay('sig-1', '"disk-etag-v1"', {
    minFileBytes: 4 * 1024 * 1024,
    commitSeek: true,
  });
  expect(firstRun.requests.length).toBeGreaterThanOrEqual(3);
  expect(firstRun.entryCount).toBeGreaterThanOrEqual(3);

  // Pass 2: after reload/remount with a brand-new signed URL but identical ETag,
  // only chunk 0 hits the network to verify version; remaining chunks load from Cache API immediately.
  const secondRun = await mountAndPlay('sig-2', '"disk-etag-v1"', {
    minFileBytes: 4 * 1024 * 1024,
  });
  expect(secondRun.requests).toEqual(['bytes=0-2097151']);

  // Pass 3: when the server's ETag changes, stale disk chunks are ignored and re-fetched.
  const updatedRun = await mountAndPlay('sig-3', '"disk-etag-v2"', {
    minFileBytes: 4 * 1024 * 1024,
  });
  expect(updatedRun.requests.length).toBeGreaterThanOrEqual(3);
});

test('small files under the L2 disk-cache threshold fetch the remainder in one Range request', async ({
  page,
}) => {
  const seconds = 110; // ~9.7 MB mono 44.1 kHz 16-bit WAV (< 20 MiB default disk threshold)
  const totalBytes = 44 + rate * seconds * 2;
  const runCase = async (urlToken: string, minFileBytes?: number) => {
    await page.goto('/');
    await page.evaluate(
      async ({ frames, sampleRate, token, minBytes }) => {
        const total = 44 + frames * 2;
        const header = new ArrayBuffer(44);
        const view = new DataView(header);
        const bytes = new Uint8Array(header);
        bytes.set([0x52, 0x49, 0x46, 0x46], 0);
        view.setUint32(4, total - 8, true);
        bytes.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        bytes.set([0x64, 0x61, 0x74, 0x61], 36);
        view.setUint32(40, frames * 2, true);

        const requests: string[] = [];
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (!url.includes(token)) return origFetch(input, init);
          const range = new Headers(init?.headers).get('Range') ?? '';
          requests.push(range);
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
          const slice = new Uint8Array(end - start + 1);
          if (start < 44) slice.set(bytes.subarray(start, Math.min(44, end + 1)), 0);
          return Promise.resolve(
            new Response(slice, {
              status: 206,
              headers: {
                'content-type': 'audio/wav',
                'accept-ranges': 'bytes',
                'content-range': `bytes ${start}-${end}/${total}`,
                'content-length': String(slice.byteLength),
                etag: '"small-fastpath-v1"',
              },
            }),
          );
        };
        (window as unknown as { rangeRequests: string[] }).rangeRequests = requests;

        const modUrl = '/aplayer.mjs';
        const { default: APlayer } = await import(modUrl);
        const container = document.querySelector<HTMLElement>('#player');
        if (!container) throw new Error('missing #player');
        container.textContent = '';
        const player = new APlayer({
          container,
          gapless:
            minBytes === undefined
              ? { sampleRate }
              : { sampleRate, diskCache: { minFileBytes: minBytes } },
          preload: 'none',
          audio: [{ name: 'Small Track', url: `/small-fastpath/${token}.wav` }],
        });
        Object.assign(window, { player, rangeRequests: requests });
      },
      { frames: rate * seconds, sampleRate: rate, token: urlToken, minBytes: minFileBytes },
    );
    await page.locator('#player .aplayer-button').click();
    await page.waitForFunction(
      (duration) => {
        const { buffered } = (window as unknown as { player: { audio: HTMLMediaElement } }).player
          .audio;
        return (
          buffered.length === 1 && buffered.start(0) === 0 && buffered.end(0) >= duration - 0.1
        );
      },
      seconds,
      { timeout: 20_000 },
    );
    return page.evaluate(() => [
      ...(window as unknown as { rangeRequests: string[] }).rangeRequests,
    ]);
  };

  // Default 20 MiB threshold: ~9.7 MB file uses 2 Range requests (2 MiB probe + whole remainder).
  const smallRequests = await runCase('ram-only');
  expect(smallRequests).toEqual(['bytes=0-2097151', `bytes=2097152-${totalBytes - 1}`]);

  // Disk-eligible file (>= minFileBytes): stays on the 4 MiB aligned grid for Cache API reuse.
  const chunkedRequests = await runCase('disk-eligible', 4 * 1024 * 1024);
  expect(chunkedRequests).toEqual([
    'bytes=0-2097151',
    'bytes=2097152-4194303',
    'bytes=4194304-8388607',
    `bytes=8388608-${totalBytes - 1}`,
  ]);

  // A background-preloaded next track promoted on transition must also leave 2 MiB preload
  // mode once activated (never stuck at 2 MiB, 2 MiB, 2 MiB...).
  const runPreloadedCase = async (urlToken: string, minFileBytes?: number) => {
    await page.goto('/');
    await page.evaluate(
      async ({ shortFrames, longFrames, sampleRate, token, minBytes }) => {
        const makeHeader = (frames: number) => {
          const total = 44 + frames * 2;
          const header = new ArrayBuffer(44);
          const view = new DataView(header);
          const bytes = new Uint8Array(header);
          bytes.set([0x52, 0x49, 0x46, 0x46], 0);
          view.setUint32(4, total - 8, true);
          bytes.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
          view.setUint32(16, 16, true);
          view.setUint16(20, 1, true);
          view.setUint16(22, 1, true);
          view.setUint32(24, sampleRate, true);
          view.setUint32(28, sampleRate * 2, true);
          view.setUint16(32, 2, true);
          view.setUint16(34, 16, true);
          bytes.set([0x64, 0x61, 0x74, 0x61], 36);
          view.setUint32(40, frames * 2, true);
          return { total, bytes };
        };
        const shortFile = makeHeader(shortFrames);
        const longFile = makeHeader(longFrames);
        const nextRequests: string[] = [];
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const isShort = url.includes(`/${token}-1.wav`);
          const isLong = url.includes(`/${token}-2.wav`);
          if (!isShort && !isLong) return origFetch(input, init);
          const f = isShort ? shortFile : longFile;
          const range = new Headers(init?.headers).get('Range') ?? '';
          if (isLong) nextRequests.push(range);
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Math.min(Number(match[2]), f.total - 1) : f.total - 1;
          const slice = new Uint8Array(end - start + 1);
          if (start < 44) slice.set(f.bytes.subarray(start, Math.min(44, end + 1)), 0);
          return Promise.resolve(
            new Response(slice, {
              status: 206,
              headers: {
                'content-type': 'audio/wav',
                'accept-ranges': 'bytes',
                'content-range': `bytes ${start}-${end}/${f.total}`,
                'content-length': String(slice.byteLength),
                etag: `"preloaded-${token}"`,
              },
            }),
          );
        };
        const modUrl = '/aplayer.mjs';
        const { default: APlayer } = await import(modUrl);
        const container = document.querySelector<HTMLElement>('#player');
        if (!container) throw new Error('missing #player');
        container.textContent = '';
        const player = new APlayer({
          container,
          gapless:
            minBytes === undefined
              ? { sampleRate }
              : { sampleRate, diskCache: { minFileBytes: minBytes } },
          preload: 'none',
          audio: [
            { name: 'Opener', url: `/preloaded-fastpath/${token}-1.wav` },
            { name: 'Promoted', url: `/preloaded-fastpath/${token}-2.wav` },
          ],
        });
        Object.assign(window, { player, nextRequests });
      },
      {
        shortFrames: Math.round(rate * 1.2),
        longFrames: rate * seconds,
        sampleRate: rate,
        token: urlToken,
        minBytes: minFileBytes,
      },
    );
    await page.locator('#player .aplayer-button').click();
    // Wait until Track 2 has preloaded (chunk 0) AND promoted to active AND buffered to 100%.
    await page.waitForFunction(
      (duration) => {
        const p = (
          window as unknown as {
            player: { list: { index: number }; audio: HTMLMediaElement };
          }
        ).player;
        const { buffered } = p.audio;
        return (
          p.list.index === 1 &&
          buffered.length === 1 &&
          buffered.start(0) === 0 &&
          buffered.end(0) >= duration - 0.1
        );
      },
      seconds,
      { timeout: 20_000 },
    );
    return page.evaluate(() => [...(window as unknown as { nextRequests: string[] }).nextRequests]);
  };

  expect(await runPreloadedCase('preloaded-small')).toEqual([
    'bytes=0-2097151',
    `bytes=2097152-${totalBytes - 1}`,
  ]);
  expect(await runPreloadedCase('preloaded-large', 4 * 1024 * 1024)).toEqual([
    'bytes=0-2097151',
    'bytes=2097152-4194303',
    'bytes=4194304-8388607',
    `bytes=8388608-${totalBytes - 1}`,
  ]);
});

test('AudioWorklet processorerror recovers cleanly to native playback from confirmed position', async ({
  page,
}) => {
  const track = wav(0, rate * 4);
  await page.route('**/worklet-error/track.wav', (route) =>
    route.fulfill({
      body: track,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(track.byteLength),
      },
    }),
  );

  await page.addInitScript(() => {
    const NativeNode = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends NativeNode {
      constructor(...args: ConstructorParameters<typeof AudioWorkletNode>) {
        super(...args);
        (window as unknown as { __lastWorklet?: AudioWorkletNode }).__lastWorklet = this;
      }
    };
  });

  await page.goto('/');
  await page.evaluate(async () => {
    const url = '/aplayer.mjs';
    const { default: APlayer } = await import(url);
    const player = new APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      gapless: { sampleRate: 44100 },
      preload: 'none',
      audio: [{ name: 'Worklet Recover', url: '/worklet-error/track.wav' }],
    });
    Object.assign(window, { player });
  });

  await page.locator('#player .aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.25);

  const beforeErrorTime = await page.evaluate(() => {
    const t = window.player.audio.currentTime;
    const node = (window as unknown as { __lastWorklet?: AudioWorkletNode }).__lastWorklet;
    node?.onprocessorerror?.(new ErrorEvent('processorerror'));
    return t;
  });

  // Must seamlessly hand off to native playback instead of advancing silently on a dead worklet.
  await page.waitForFunction(
    (minTime) =>
      window.player.audio.currentTime > minTime + 0.15 &&
      !window.player.audio.paused &&
      Boolean((window.player.albumAudio as unknown as { native?: HTMLAudioElement }).native),
    beforeErrorTime,
    { timeout: 5000 },
  );
});

test('spurious 416 seek response does not silently end and skip the track', async ({ page }) => {
  const track1 = wav(0, rate * 6);
  const track2 = wav(0, rate * 2);

  await page.route('**/bad-416/track-1.wav', (route) =>
    route.fulfill({
      body: track1,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(track1.byteLength),
      },
    }),
  );
  await page.route('**/bad-416/track-2.wav', (route) =>
    route.fulfill({
      body: track2,
      headers: {
        'content-type': 'audio/wav',
        'content-length': String(track2.byteLength),
      },
    }),
  );

  await page.goto('/');
  await page.evaluate(
    async ({ prefixBytes, totalLength }) => {
      const origFetch = window.fetch.bind(window);
      let seek416Hits = 0;
      const prefix = new Uint8Array(prefixBytes);
      window.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/bad-416/track-1.wav')) {
          const headers = new Headers(init?.headers);
          if (headers.get('Range')) {
            seek416Hits++;
            return new Response(null, {
              status: 416,
              headers: { 'content-range': `bytes */${totalLength}` },
            });
          }
          // Deliver the first 0.5 s and keep the stream open so seek(2.0) must issue a Range request.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(prefix.slice());
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'audio/wav',
              'accept-ranges': 'bytes',
              'content-length': String(totalLength),
            },
          });
        }
        return origFetch(input, init);
      };
      const modUrl = '/aplayer.mjs';
      const { default: APlayer } = await import(modUrl);
      const player = new APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless: { sampleRate: 44100 },
        preload: 'none',
        audio: [
          { name: 'Track 1', url: '/bad-416/track-1.wav' },
          { name: 'Track 2', url: '/bad-416/track-2.wav' },
        ],
      });
      Object.assign(window, { player, getSeek416Hits: () => seek416Hits });
    },
    { prefixBytes: Array.from(track1.subarray(0, 44 + rate)), totalLength: track1.byteLength },
  );

  await page.locator('#player .aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  // Seek past the cached 0.5 s prefix (and > RANGE_SEEK_REUSE_BYTES = 256 KiB -> seek to 5.0 s).
  await page.evaluate(() => window.player.seek(5.0));
  await page.waitForFunction(
    () => (window as unknown as { getSeek416Hits: () => number }).getSeek416Hits() > 0,
    undefined,
    { timeout: 5000 },
  );
  await page.waitForTimeout(400);
  // Must stay on Track 1 (falling back cleanly to native), NEVER silently skip to Track 2!
  await expect(page.locator('#player .aplayer-title')).toHaveText('Track 1');
});

test('slow mid-track Range seek past 4s startup budget stays in worklet and hands off gaplessly in playing state', async ({
  page,
}) => {
  const track1 = wav(0, rate * 6);
  const track2 = wav(0, rate * 3);

  await page.route('**/slow-range/track-2.wav', (route) =>
    route.fulfill({
      body: track2,
      headers: {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'content-length': String(track2.byteLength),
      },
    }),
  );

  await page.goto('/');
  await page.evaluate(
    async ({ fullBytes, prefixLen }) => {
      const full = new Uint8Array(fullBytes);
      const origFetch = window.fetch.bind(window);
      const rangeStarts: number[] = [];
      const msStates: Array<{ title: string | undefined; state: string }> = [];
      let currentPb: MediaSessionPlaybackState = 'none';
      let currentMeta: MediaMetadata | null = null;
      Object.defineProperty(navigator, 'mediaSession', {
        configurable: true,
        value: {
          get metadata() {
            return currentMeta;
          },
          set metadata(v: MediaMetadata | null) {
            currentMeta = v;
          },
          get playbackState() {
            return currentPb;
          },
          set playbackState(v: MediaSessionPlaybackState) {
            currentPb = v;
            msStates.push({ title: currentMeta?.title, state: v });
          },
          setPositionState() {},
          setActionHandler() {},
        },
      });
      window.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/slow-range/track-1.wav')) {
          const range = new Headers(init?.headers).get('Range');
          const match = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
          const start = match ? Number(match[1]) : 0;
          if (range && start > 0) {
            rangeStarts.push(start);
            // Exceed STARTUP_STALL_MS (4000ms) while staying within STREAM_STALL_MS (12000ms),
            // honoring AbortSignal so a premature 4s timeout fails this test reliably.
            await new Promise<void>((resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted) {
                reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
                return;
              }
              const onAbort = () => {
                clearTimeout(timer);
                reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
              };
              const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              }, 4300);
              signal?.addEventListener('abort', onAbort, { once: true });
            });
            const end = match?.[2]
              ? Math.min(full.byteLength - 1, Number(match[2]))
              : full.byteLength - 1;
            const slice = full.subarray(start, end + 1);
            return new Response(slice, {
              status: 206,
              headers: {
                'content-type': 'audio/wav',
                'accept-ranges': 'bytes',
                'content-range': `bytes ${start}-${end}/${full.byteLength}`,
                'content-length': String(slice.byteLength),
              },
            });
          }
          // Deliver prefix and stall so the tail seek must issue a Range request.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(full.subarray(0, prefixLen).slice());
            },
          });
          return new Response(stream, {
            status: range ? 206 : 200,
            headers: {
              'content-type': 'audio/wav',
              'accept-ranges': 'bytes',
              ...(range
                ? { 'content-range': `bytes 0-${full.byteLength - 1}/${full.byteLength}` }
                : { 'content-length': String(full.byteLength) }),
            },
          });
        }
        return origFetch(input, init);
      };
      const modUrl = '/aplayer.mjs';
      const { default: APlayer } = await import(modUrl);
      const player = new APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless: { sampleRate: 44100 },
        loop: 'none',
        preload: 'none',
        audio: [
          { name: 'Track 1', url: '/slow-range/track-1.wav' },
          { name: 'Track 2', url: '/slow-range/track-2.wav' },
        ],
      });
      let gaplessAdoptOnSwitch = false;
      player.on('emptied', () => {
        if (player.albumAudio?.isGaplessTransition) gaplessAdoptOnSwitch = true;
      });
      Object.assign(window, {
        player,
        getSlowRangeReport: () => ({
          rangeStarts: [...rangeStarts],
          gaplessAdoptOnSwitch,
          paused: player.paused,
          playbackState: navigator.mediaSession.playbackState,
          title: navigator.mediaSession.metadata?.title,
          msStates: [...msStates],
        }),
      });
    },
    { fullBytes: Array.from(track1), prefixLen: 44 + rate },
  );

  await page.locator('#player .aplayer-button').click();
  await page.waitForFunction(() => window.player.audio.currentTime > 0.1);
  // Seek to uncached tail (> RANGE_SEEK_REUSE_BYTES past prefix)
  await page.evaluate(() => window.player.seek(5.2));
  await expect(page.locator('#player .aplayer-title')).toHaveText('Track 2', { timeout: 15000 });
  await page.waitForFunction(() => window.player.audio.currentTime > 0.2, undefined, {
    timeout: 5000,
  });

  const report = await page.evaluate(() =>
    (
      window as unknown as {
        getSlowRangeReport: () => {
          rangeStarts: number[];
          gaplessAdoptOnSwitch: boolean;
          paused: boolean;
          playbackState: string;
          title: string | undefined;
          msStates: Array<{ title: string | undefined; state: string }>;
        };
      }
    ).getSlowRangeReport(),
  );
  // The seek issues exactly one Range request at its target, never retried or duplicated.
  // A later request may start before it, filling the gap the seek skipped.
  const [seekStart = 0] = report.rangeStarts;
  expect(seekStart).toBeGreaterThan(44 + rate * 5 * 2 - 64 * 1024);
  expect(report.rangeStarts.filter((start) => start >= seekStart)).toEqual([seekStart]);
  expect(report.gaplessAdoptOnSwitch).toBe(true);
  expect(report.paused).toBe(false);
  expect(report.playbackState).toBe('playing');
  expect(report.title).toBe('Track 2');
  expect(report.msStates.filter((s) => s.title === 'Track 2').map((s) => s.state)).not.toContain(
    'paused',
  );
});
