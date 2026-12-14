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

test('media keys preserve pointer and keyboard focus across tab switches', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'CDP controls real window focus for this regression.');
  await mount(page);
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const other = await page.context().newPage();
  const otherSession = await page.context().newCDPSession(other);
  await otherSession.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await page.bringToFront();
  const slider = page.getByRole('slider');
  for (const outline of ['none', 'solid']) {
    await slider.click();
    if (outline === 'solid') await slider.press('ArrowRight');
    await page.keyboard.press('MediaTrackNext');
    await expect(slider).toBeFocused();
    await expect(slider).toHaveCSS('outline-style', outline);
    await other.bringToFront();
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
    await page.bringToFront();
    await expect(slider).toBeFocused();
    await page.keyboard.press('MediaPlayPause');
    await expect(slider).toHaveCSS('outline-style', outline);
  }
  await slider.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(slider).toBeFocused();
  await expect(slider).toHaveCSS('outline-style', 'solid');
  const title = page.locator('.aplayer-list-select').first();
  await title.click();
  await page.keyboard.press('MediaTrackPrevious');
  await expect(title).toBeFocused();
  await expect(page.locator('.aplayer-list li').first()).toHaveCSS('outline-style', 'none');
  await title.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.aplayer-list li').first()).toHaveCSS('outline-style', 'solid');
});

test('a playlist mounted hidden adapts its controls as the same container resizes @mobile', async ({
  page,
  isMobile,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>('#player')!;
    container.style.display = 'none';
    window.player = new window.APlayer({
      container,
      lrcType: 1,
      preload: 'none',
      audio: [{ url: '/1.wav' }, { url: '/2.wav' }],
    });
    container.style.removeProperty('display');
  });
  const root = page.locator('#player');
  const menu = root.getByRole('button', { name: 'Playlist' });
  const shuffle = root.getByRole('button', { name: 'Shuffle' });
  for (const width of [270, 800, 320]) {
    await root.evaluate((el, width) => {
      el.style.width = `${width}px`;
    }, width);
    await expect(shuffle).toBeVisible();
    const cover = (await root.locator('.aplayer-pic').boundingBox())!;
    await expect
      .poll(async () => {
        const seek = (await root.getByRole('slider').boundingBox())!;
        return seek.y >= cover.y + cover.height;
      })
      .toBe(width <= 360);
    const clock = (await root.locator('.aplayer-time-inner').boundingBox())!;
    const seek = (await root.getByRole('slider').boundingBox())!;
    expect(seek.width).toBeGreaterThan(24);
    const bounds = (await root.boundingBox())!;
    for (const button of [shuffle, root.getByRole('button', { name: /^Repeat/ }), menu]) {
      const rect = (await button.boundingBox())!;
      expect(Math.abs(rect.y + rect.height / 2 - clock.y - clock.height / 2)).toBeLessThan(2);
      expect(rect.x + rect.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      if (isMobile) expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(24);
    }
    if (isMobile) await menu.tap();
    else await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await menu.press('Enter');
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
  }
});

test('the expanded fixed player follows the viewport after mounting on a narrow screen', async ({
  page,
}) => {
  await page.setViewportSize({ width: 280, height: 700 });
  await mount(page, true);
  const root = page.locator('#player');
  await root.getByRole('button', { name: 'Toggle compact player' }).click();
  const body = root.locator('.aplayer-body');
  for (const width of [280, 900, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await expect.poll(async () => (await body.boundingBox())?.width).toBe(Math.min(width, 400));
    await expect(root.getByRole('button', { name: 'Shuffle' })).toBeVisible();
  }
});

test('fixed and embedded touch controls have compact gaps and distinct tap targets @mobile', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Touch layout');
  for (const fixed of [false, true]) {
    await page.setViewportSize({ width: 320, height: 812 });
    await mount(page, fixed);
    const root = page.locator('#player');
    if (fixed) await root.getByRole('button', { name: 'Toggle compact player' }).tap();
    const shuffle = root.getByRole('button', { name: 'Shuffle' });
    const repeat = root.getByRole('button', { name: /^Repeat/ });
    const menu = root.getByRole('button', { name: 'Playlist' });
    for (const [width, height] of [
      [320, 812],
      [844, 390],
      [375, 812],
    ]) {
      await page.setViewportSize({ width, height });
      if (fixed)
        await expect
          .poll(async () => (await root.locator('.aplayer-body').boundingBox())?.width)
          .toBe(Math.min(width, 400));
      // The playlist button shares the transport row in the fixed player.
      const rows = fixed
        ? [
            [shuffle, repeat],
            [root.getByRole('button', { name: 'Next track' }), menu],
          ]
        : [[shuffle, repeat, menu]];
      for (const row of rows) {
        let previous: { buttonRight: number; iconRight: number } | undefined;
        for (const btn of row) {
          const hit = (await btn.boundingBox())!;
          const icon = (await btn.locator('svg').boundingBox())!;
          expect(Math.min(hit.width, hit.height)).toBeGreaterThanOrEqual(25);
          if (previous) {
            expect(hit.x).toBeGreaterThanOrEqual(previous.buttonRight - 0.5);
            expect(icon.x - previous.iconRight).toBeCloseTo(4, 0);
          }
          previous = { buttonRight: hit.x + hit.width, iconRight: icon.x + icon.width };
        }
      }
      for (const [btn, attr] of [
        [shuffle, 'aria-pressed'],
        [repeat, 'aria-label'],
        [menu, 'aria-expanded'],
      ] as const) {
        const before = await btn.getAttribute(attr);
        await btn.tap();
        await expect(btn).not.toHaveAttribute(attr, before!);
      }
    }
  }
});

test('playlist indices are centered and keep titles left-aligned across digit widths', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const audio = Array.from({ length: 12 }, (_, i) => ({
      name: `Track ${i + 1}`,
      artist: 'Artist',
      url: '/a.wav',
    }));
    window.player = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio,
    });
  });

  const root = page.locator('#player');
  const firstIndex = root.locator('.aplayer-list-index').nth(0);
  const tenthIndex = root.locator('.aplayer-list-index').nth(9);
  await expect(firstIndex).toHaveCSS('text-align', 'center');
  await expect(firstIndex).toHaveCSS('font-variant-numeric', 'tabular-nums');

  const firstTitle = (await root.locator('.aplayer-list-title').nth(0).boundingBox())!;
  const tenthTitle = (await root.locator('.aplayer-list-title').nth(9).boundingBox())!;
  expect(Math.abs(firstTitle.x - tenthTitle.x)).toBeLessThan(0.5);

  const firstBox = (await firstIndex.boundingBox())!;
  const tenthBox = (await tenthIndex.boundingBox())!;
  expect(Math.abs(firstBox.width - tenthBox.width)).toBeLessThan(0.5);

  // Removing back to single-digit length updates the width variable and keeps titles aligned.
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) window.player.list.remove(window.player.list.audios.length - 1);
  });
  const widthVar = await root
    .locator('.aplayer-list ol')
    .evaluate((el) => (el as HTMLElement).style.getPropertyValue('--aplayer-list-index-width'));
  expect(widthVar).toBe('1ch');
  const title1 = (await root.locator('.aplayer-list-title').nth(0).boundingBox())!;
  const title9 = (await root.locator('.aplayer-list-title').nth(8).boundingBox())!;
  expect(Math.abs(title1.x - title9.x)).toBeLessThan(0.5);
});

test('sibling players sharing storageName sync volume and mute live while custom storageName stays isolated', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    localStorage.removeItem('aplayer-setting');
    localStorage.removeItem('isolated-setting');
    const host = document.body;
    const mk = (id: string) => {
      const el = document.createElement('div');
      el.id = id;
      host.appendChild(el);
      return el;
    };
    const p1 = new window.APlayer({
      container: mk('p1'),
      preload: 'none',
      volume: 0.7,
      audio: [{ name: 'A', artist: 'X', url: '/a.wav' }],
    });
    const p2 = new window.APlayer({
      container: mk('p2'),
      preload: 'none',
      volume: 0.7,
      audio: [{ name: 'B', artist: 'Y', url: '/b.wav' }],
    });
    const p3 = new window.APlayer({
      container: mk('p3'),
      preload: 'none',
      volume: 0.9,
      storageName: 'isolated-setting',
      audio: [{ name: 'C', artist: 'Z', url: '/a.wav' }],
    });
    Object.assign(window, { p1, p2, p3 });
  });

  // Changing volume on p1 syncs p2 immediately while leaving p3 isolated.
  await page.evaluate(() =>
    (window as unknown as { p1: { volume: (v: number) => void } }).p1.volume(0.25),
  );
  const afterVol = await page.evaluate(() => {
    const w = window as unknown as {
      p1: { volume: () => number };
      p2: { volume: () => number; container: HTMLElement };
      p3: { volume: () => number };
    };
    return {
      v1: w.p1.volume(),
      v2: w.p2.volume(),
      v3: w.p3.volume(),
      bar2: (w.p2.container.querySelector('.aplayer-volume') as HTMLElement).style.height,
    };
  });
  expect(afterVol).toEqual({ v1: 0.25, v2: 0.25, v3: 0.9, bar2: '25%' });

  // Muting p1 via the volume button mirrors mute to p2 without touching p3.
  await page.locator('#p1 .aplayer-volume-wrap > button').click();
  const afterMute = await page.evaluate(() => {
    const w = window as unknown as {
      p1: { volume: () => number; audio: { muted: boolean } };
      p2: { volume: () => number; audio: { muted: boolean }; container: HTMLElement };
      p3: { volume: () => number; audio: { muted: boolean } };
    };
    return {
      m1: w.p1.audio.muted,
      m2: w.p2.audio.muted,
      m3: w.p3.audio.muted,
      bar2: (w.p2.container.querySelector('.aplayer-volume') as HTMLElement).style.height,
    };
  });
  expect(afterMute).toEqual({ m1: true, m2: true, m3: false, bar2: '0%' });

  // Unmuting restores both p1 and p2.
  await page.locator('#p1 .aplayer-volume-wrap > button').click();
  const afterUnmute = await page.evaluate(() => {
    const w = window as unknown as {
      p1: { volume: () => number };
      p2: { volume: () => number; container: HTMLElement };
    };
    return {
      v1: w.p1.volume(),
      v2: w.p2.volume(),
      bar2: (w.p2.container.querySelector('.aplayer-volume') as HTMLElement).style.height,
    };
  });
  expect(afterUnmute).toEqual({ v1: 0.25, v2: 0.25, bar2: '25%' });
});

test('volume control toggles reactively with pointer capability without reload and stays interactive', async ({
  page,
}) => {
  await page.goto('/');
  await page.evaluate(() => {
    let coarse = true;
    const listeners = new Set<() => void>();
    const origMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = ((query: string) => {
      if (query !== '(hover: none) and (pointer: coarse)') return origMatchMedia(query);
      const mql = {
        media: query,
        get matches() {
          return coarse;
        },
        onchange: null,
        addEventListener: (_: string, fn: () => void, opts?: AddEventListenerOptions) => {
          listeners.add(fn);
          opts?.signal?.addEventListener('abort', () => listeners.delete(fn));
        },
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      } as unknown as MediaQueryList;
      return mql;
    }) as typeof window.matchMedia;
    (window as unknown as { setCoarse: (v: boolean) => void }).setCoarse = (v: boolean) => {
      coarse = v;
      for (const fn of listeners) fn();
    };
  });
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    window.player = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      volume: 0.6,
      audio: [{ name: 'A', artist: 'X', url: '/a.wav' }],
    });
  });

  const root = page.locator('#player');
  const volWrap = root.locator('.aplayer-volume-wrap');
  // Mounted in coarse-touch mode: volume icon starts hidden (3 control icons).
  await expect(root).toHaveClass(/aplayer-mobile/);
  await expect(volWrap).toBeHidden();

  // Switch live to fine-pointer desktop mode without reload: volume icon appears (4 icons) and works.
  await page.evaluate(() =>
    (window as unknown as { setCoarse: (v: boolean) => void }).setCoarse(false),
  );
  await expect(root).not.toHaveClass(/aplayer-mobile/);
  await expect(volWrap).toBeVisible();
  await volWrap.locator('> button').click();
  expect(await page.evaluate(() => window.player.audio.muted)).toBe(true);

  // Switch back to coarse-touch mode without reload: volume icon hides again cleanly.
  await page.evaluate(() =>
    (window as unknown as { setCoarse: (v: boolean) => void }).setCoarse(true),
  );
  await expect(root).toHaveClass(/aplayer-mobile/);
  await expect(volWrap).toBeHidden();
});
