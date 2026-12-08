import { test, expect, type Page } from '@playwright/test';

async function mount(page: Page, fixed = false) {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate((fixed) => {
    const w = window;
    const form = document.createElement('form');
    form.onsubmit = (event) => {
      event.preventDefault();
      w.submitted = true;
    };
    const container = document.querySelector<HTMLElement>('#player')!;
    container.before(form);
    form.append(container);
    w.player = new w.APlayer({
      container,
      fixed,
      preload: 'none',
      audio: [
        { name: 'One', url: '/1.wav' },
        { name: 'Two', url: '/2.wav' },
      ],
    });
  }, fixed);
}

for (const fixed of [false, true]) {
  test(`${fixed ? 'fixed' : 'inline'} controls preserve skin structure and support keyboard seeking`, async ({
    page,
  }) => {
    await mount(page, fixed);
    const root = page.locator('#player');
    const children = await root
      .locator(':scope > div')
      .evaluateAll((nodes) => nodes.map((n) => n.className.split(' ')[0]));
    expect(children).toEqual(
      fixed ? ['aplayer-list', 'aplayer-body', 'aplayer-lrc'] : ['aplayer-body', 'aplayer-list'],
    );
    await expect(root.locator('.aplayer-lrc-contents')).toHaveCount(1);
    await expect(root.locator('button:not([type=button]),button:not([aria-label])')).toHaveCount(0);
    if (fixed) {
      await root.getByRole('button', { name: 'Toggle compact player' }).press('Enter');
      await root.getByRole('button', { name: 'Next track' }).press('Space');
      await expect(root.locator('.aplayer-title')).toHaveText('Two');
      await root.getByRole('button', { name: 'Previous track' }).press('Enter');
      await expect(root.locator('.aplayer-title')).toHaveText('One');
    }
    // Supply deterministic native metadata without a network/decoder dependency.
    await page.evaluate(() => {
      const p = window.player;
      Object.defineProperty(p.audio, 'duration', { value: 12 });
      Object.defineProperty(p.audio, 'currentTime', { value: 0, writable: true });
      p.audio.dispatchEvent(new Event('durationchange'));
    });
    const slider = root.getByRole('slider', { name: 'Playback position' });
    for (const [key, expected] of [
      ['ArrowRight', '5'],
      ['End', '12'],
      ['ArrowLeft', '7'],
      ['Home', '0'],
    ]) {
      await slider.press(key);
      await expect(slider).toHaveAttribute('aria-valuenow', expected);
      expect(await page.evaluate(() => window.player.audio.currentTime)).toBe(Number(expected));
    }
    expect(await page.evaluate(() => !!window.submitted)).toBe(false);
  });
}

test('subscriptions detach independently and unmount releases active drags', async ({ page }) => {
  await mount(page);
  const result = await page.evaluate(() => {
    const p = window.player;
    const seen: number[] = [];
    const listener = ({ index }: { index: number }) => seen.push(index);
    const stop = p.on('listswitch', listener);
    p.on('listswitch', listener);
    p.list.switch(1);
    stop();
    stop();
    p.list.switch(0);
    let seeks = 0;
    p.seek = () => {
      seeks++;
    };
    p.template.barWrap.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, isPrimary: true }),
    );
    p.destroy();
    document.dispatchEvent(new PointerEvent('pointerup', { clientX: 0 }));
    return { seen, seeks };
  });
  expect(result).toEqual({ seen: [1, 1, 0], seeks: 0 });
});

test('storage accepts saved silence, malformed preferences and blocked writes', async ({
  page,
}) => {
  await mount(page);
  const volumes = await page.evaluate(() => {
    const w = window;
    w.player.destroy();
    const make = () =>
      new w.APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        volume: 0.65,
        audio: [],
      });
    localStorage.setItem('aplayer-setting', '{"volume":0}');
    const saved = make();
    const zero = saved.volume();
    saved.destroy();
    localStorage.setItem('aplayer-setting', '{');
    const invalid = make();
    const fallback = invalid.volume();
    invalid.destroy();
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    const blocked = make();
    blocked.volume(0.25);
    const value = blocked.volume();
    blocked.destroy();
    return [zero, fallback, value];
  });
  expect(volumes).toEqual([0, 0.65, 0.25]);
});

test('both embedded lyric rows fit and scroll by a full line @mobile', async ({ page }) => {
  await mount(page);
  const rows = await page.evaluate(() => {
    window.player.destroy();
    const container = document.querySelector<HTMLElement>('#player')!;
    container.style.width = '300px';
    const longLine = 'playing the next song '.repeat(6).trim();
    const p = new window.APlayer({
      container,
      lrcType: 1,
      audio: {
        name: 'Lyrics',
        url: '/test.wav',
        lrc: `[00:00]Opening\n[00:01]${longLine}\n[00:02]gypsy`,
      },
    });
    p.lrc!.container.style.transition = 'none';
    p.lrc!.update(1.5);
    const viewport = p.template.lrcWrap.getBoundingClientRect();
    const active = p.lrc!.container.children[1] as HTMLElement;
    const current = active.getBoundingClientRect();
    const next = p.lrc!.container.children[2]!.getBoundingClientRect();
    return {
      longLineOverflows: active.scrollWidth > active.clientWidth,
      hasFullText: active.title === longLine && active.textContent === longLine,
      top: current.top - viewport.top,
      spare: viewport.bottom - next.bottom,
      height: next.height,
    };
  });
  expect(rows.longLineOverflows).toBe(true);
  expect(rows.hasFullText).toBe(true);
  expect(Math.abs(rows.top)).toBeLessThan(1);
  expect(rows.spare).toBeGreaterThanOrEqual(-0.5);
  expect(rows.height).toBeGreaterThanOrEqual(18);
});
