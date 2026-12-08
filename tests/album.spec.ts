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
          this.written = 0;
          this.started = false;
          this.actual = new Float32Array(${total}).fill(NaN);
          this.control = new Float32Array(${total}).fill(NaN);
        }
        process(inputs, outputs) {
          for (let i = 0; i < outputs[0][0].length && this.written < ${total}; i++) {
            const actual = inputs[0][0]?.[i] ?? 0;
            const control = inputs[1][0]?.[i] ?? 0;
            // The fixture starts at a nonzero sample. Capture the first sound on
            // either input, including any output that precedes the reference.
            if (!this.started && actual === 0 && control === 0) continue;
            this.started = true;
            this.actual[this.written] = actual;
            this.control[this.written++] = control;
          }
          if (this.written < ${total}) return true;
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
        constructor(options?: AudioContextOptions) {
          super({ sampleRate: 48000, ...options });
        }
        override createGain() {
          const gain = super.createGain();
          this.connected = this.audioWorklet.addModule(tapModule).then(() => {
            const tap = new AudioWorkletNode(this, 'tap', { numberOfInputs: 2 });
            tap.port.onmessage = ({ data }) => Object.assign(window, { rendered: data });
            gain.connect(tap, 0, 0);
            tap.connect(this.destination);
            this.reference = super.createBufferSource();
            this.reference.buffer = (window as Window & { master?: AudioBuffer }).master!;
            this.reference.connect(tap, 0, 1);
          });
          return gain;
        }
        override createBufferSource() {
          const node = super.createBufferSource();
          const start = node.start.bind(node);
          node.start = (when = 0, offset = 0) => {
            if (this.reference) {
              this.reference.start(when, offset);
              this.reference = undefined;
            }
            start(when, offset);
          };
          return node;
        }
        override async resume() {
          await Promise.all([super.resume(), this.connected]);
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
