import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
});

test('immutable inputs can be shared by players and playlist edits preserve DOM identity', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const Player = window.APlayer;
    const root = document.querySelector<HTMLElement>('#player')!;
    const other = document.body.appendChild(document.createElement('div'));
    const track = Object.freeze({ title: 'Original', author: 'Artist', url: '/a.wav' });
    const tracks = Object.freeze([track]);
    const options = Object.freeze({ container: root, music: tracks, preload: 'none' });
    const a = new Player(options);
    const b = new Player({ ...options, container: other });
    const row = root.querySelector('li')!;
    a.list.add(Object.freeze({ name: 'Extra', url: '/b.wav', theme: '#ff0000' }));
    const keptRow = row === root.querySelector('li');
    const color = (root.querySelectorAll('.aplayer-list-cur')[1] as HTMLElement).style
      .backgroundColor;
    a.list.remove(0);
    a.list.clear();
    a.play();
    a.seek(Infinity);
    a.theme();
    const state = {
      keptRow,
      color,
      second: b.list.audios[0].name,
      originalLength: tracks.length,
      empty: a.list.audios.length,
      paused: a.paused,
      time: a.template.ptime.textContent,
      noMedia: !a.nativeAudio.hasAttribute('src'),
    };
    a.destroy();
    b.destroy();
    return state;
  });
  expect(result).toEqual({
    keptRow: true,
    color: 'rgb(255, 0, 0)',
    second: 'Original',
    originalLength: 1,
    empty: 0,
    paused: true,
    time: '00:00',
    noMedia: true,
  });
});

test('remount clears fixed state, keeps host styling and needs no idle polling', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const Player = window.APlayer;
    const root = document.querySelector<HTMLElement>('#player')!;
    root.className = 'host aplayer';
    const original = window.setInterval;
    let intervals = 0;
    window.setInterval = new Proxy(original, {
      apply(target, receiver, args) {
        intervals++;
        return Reflect.apply(target, receiver, args);
      },
    });
    const fixed = new Player({ container: root, fixed: true, audio: [] });
    root.classList.add('host-mounted');
    fixed.destroy();
    fixed.destroy();
    const cleaned = [...root.classList].sort();
    const inline = new Player({ container: root, audio: [] });
    const normal =
      !root.classList.contains('aplayer-fixed') && !root.classList.contains('aplayer-narrow');
    inline.notice('Read <b>A & B</b>', 0);
    const notice = inline.template.notice;
    inline.destroy();
    return {
      cleaned,
      normal,
      intervals,
      text: notice.textContent,
      childCount: notice.children.length,
    };
  });
  expect(result).toEqual({
    cleaned: ['aplayer', 'host', 'host-mounted'],
    normal: true,
    intervals: 0,
    text: 'Read <b>A & B</b>',
    childCount: 0,
  });
});

test('remote lyrics follow the current track across cancellation, removal and backward seeking', async ({
  page,
}) => {
  await page.route('**/late.lrc', () => {}); // Keep the first request pending until navigation cancels it.
  await page.route('**/now.lrc', (route) =>
    route.fulfill({
      body: '[offset:100]\n[0:00.1][00:01.100]First\n[00:02.1]<b>Second</b>',
      contentType: 'text/plain',
    }),
  );
  const pending = page.waitForRequest('**/late.lrc');
  await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      lrcType: 3,
      preload: 'none',
      audio: [
        { url: '/a.wav', lrc: '/late.lrc' },
        { url: '/b.wav', lrc: '/now.lrc' },
      ],
    });
    window.p = p;
  });
  await pending;
  await page.evaluate(() => {
    const p = window.p;
    p.list.switch(1);
    p.list.remove(0);
  });
  const lines = page.locator('.aplayer-lrc-contents p');
  await expect(lines).toHaveCount(3);
  await expect(lines.last()).toHaveText('<b>Second</b>');
  const result = await page.evaluate(() => {
    const p = window.p;
    p.lrc!.update(2);
    const end = p.lrc!.index;
    p.lrc!.update(0);
    const beginning = p.lrc!.index;
    const times = p.lrc!.current.map((cue: [number, string]) => cue[0]);
    p.list.clear();
    const empty = p.template.lrc.children.length;
    p.destroy();
    return { end, beginning, times, empty };
  });
  expect(result).toEqual({ end: 2, beginning: 0, times: [0, 1, 2], empty: 0 });
});

test('async custom sources wait for readiness and can cancel a superseded track', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const Player = window.APlayer;
    const requests: { signal: AbortSignal; resolve: () => void }[] = [];
    let plays = 0;
    const p = new Player({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [
        { url: '/1', type: 'loader' },
        { url: '/2', type: 'loader' },
      ],
      customAudioType: {
        loader: async (
          audio: HTMLAudioElement,
          track: { url: string },
          _p: unknown,
          signal: AbortSignal,
        ) => {
          await new Promise<void>((resolve) => requests.push({ signal, resolve }));
          if (!signal.aborted) audio.dataset.ready = track.url;
        },
      },
    });
    p.audio.play = async () => {
      plays++;
    };
    p.play();
    p.list.switch(1);
    requests[0].resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = plays;
    requests[1].resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const latest = p.nativeAudio.dataset.ready;
    p.destroy();
    return { before, plays, latest, aborted: requests.every((r) => r.signal.aborted) };
  });
  expect(result).toEqual({ before: 0, plays: 1, latest: '/2', aborted: true });
});

test('a rejected play request cannot pause a newer playback attempt', async ({ page }) => {
  const paused = await page.evaluate(async () => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [{ url: '/a' }, { url: '/b' }],
    });
    let reject!: (error: Error) => void;
    p.audio.play = () =>
      new Promise((_, fail) => {
        reject = fail;
      });
    p.play();
    p.audio.play = () => Promise.resolve();
    p.list.switch(1);
    reject(new DOMException('Old request', 'NotAllowedError'));
    await Promise.resolve();
    const state = p.paused;
    p.destroy();
    return state;
  });
  expect(paused).toBe(false);
});

test('trackchange reports committed state after switches, removals and clearing', async ({
  page,
}) => {
  const states = await page.evaluate(() => {
    const p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      preload: 'none',
      audio: [
        { name: 'A', url: '/a' },
        { name: 'B', url: '/b' },
      ],
    });
    const values: unknown[] = [];
    p.on('trackchange', ({ index, track }) => {
      values.push([
        index,
        track?.name ?? null,
        track === p.currentTrack,
        p.template.title.textContent,
      ]);
    });
    p.list.switch(1);
    p.list.remove(0);
    p.list.clear();
    p.destroy();
    return values;
  });
  expect(states).toEqual([
    [1, 'B', true, 'B'],
    [0, 'B', true, 'B'],
    [null, null, true, 'No audio'],
  ]);
});
