import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
});

for (const gapless of [false, true]) {
  test(`${gapless ? 'album' : 'native'} playback continues after skipping a broken track`, async ({
    page,
  }) => {
    await page.evaluate((gapless) => {
      window.player = new window.APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        gapless,
        loop: 'none',
        preload: 'none',
        audio: [
          { name: 'Broken', url: '/missing.wav' },
          { name: 'Working', url: '/native-fallback.wav' },
        ],
      });
    }, gapless);
    const root = page.locator('#player');
    await root.locator('.aplayer-button').click();
    await expect(root.locator('.aplayer-title')).toHaveText('Working');
    await expect(root.locator('.aplayer-button')).toHaveAccessibleName('Pause');
  });
}

test('pausing after a failure keeps the next track paused', async ({ page }) => {
  await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [
        { name: 'Broken', url: '/missing.wav' },
        { name: 'Working', url: '/native-fallback.wav' },
      ],
    });
    window.player = p;
    p.on('noticeshow', () => setTimeout(() => p.pause(), 100));
    p.play();
  });
  const root = page.locator('#player');
  await expect(root.locator('.aplayer-title')).toHaveText('Working');
  await expect(root.locator('.aplayer-button')).toHaveAccessibleName('Play');
});

test('a playlist without playable tracks stops after one round', async ({ page }) => {
  await page.clock.install();
  await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [{ url: '/missing-1.wav' }, { url: '/missing-2.wav' }],
    });
    window.player = p;
    window.sequence = [];
    p.on('listswitch', ({ index }) => window.sequence.push(index));
    // Deliver failures deterministically, without depending on a decoder.
    p.audio.play = () => Promise.reject(new DOMException('', 'NotSupportedError'));
    p.play();
  });
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.player.audio.dispatchEvent(new Event('error')));
    await page.clock.runFor(2100);
  }
  // One round visits the second track; a later failure starts a new round.
  expect(await page.evaluate(() => [window.sequence, window.player.paused])).toEqual([
    [1, 0],
    true,
  ]);
});

test('undefined options keep their defaults and covers may contain quotes', async ({ page }) => {
  const state = await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      loop: undefined,
      order: undefined,
      theme: undefined,
      volume: undefined,
      preload: 'none',
      audio: { url: '/a.wav', cover: `/Don't "stop" (live).jpg` },
    });
    const { loop, order, theme, volume } = p.options;
    const cover = p.template.pic.style.backgroundImage;
    p.destroy();
    return { loop, order, theme, volume, hasCover: cover.includes("Don't") };
  });
  expect(state).toEqual({
    loop: 'all',
    order: 'list',
    theme: '#b7daff',
    volume: 0.7,
    hasCover: true,
  });
});

test('an interrupted touch restores the progress display without seeking', async ({ page }) => {
  const state = await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: { url: '/a.wav' },
    });
    Object.defineProperty(p.audio, 'duration', { value: 100 });
    Object.defineProperty(p.audio, 'currentTime', { value: 10, writable: true });
    const bar = p.template.barWrap;
    const { left, width, top } = bar.getBoundingClientRect();
    const send = (type: string, fraction: number, init: PointerEventInit = {}) =>
      bar.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 7,
          pointerType: 'touch',
          clientX: left + width * fraction,
          clientY: top,
          ...init,
        }),
      );
    send('pointerdown', 0.1);
    send('pointermove', 0.5);
    const dragging = p.template.ptime.textContent;
    send('pointercancel', 0);
    const cancelled = [p.audio.currentTime, p.template.ptime.textContent, p.disableTimeupdate];
    send('pointerdown', 0.1, { button: 2 });
    const secondary = p.disableTimeupdate;
    send('pointerdown', 0.1);
    send('pointerup', 0.5);
    const released = Math.round(p.audio.currentTime);
    p.destroy();
    return { dragging, cancelled, secondary, released };
  });
  expect(state).toEqual({
    dragging: '00:50',
    cancelled: [10, '00:10', false],
    secondary: false,
    released: 50,
  });
});
