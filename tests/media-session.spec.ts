import { expect, test, type Page } from '@playwright/test';

type Probe = {
  handlers: Map<MediaSessionAction, MediaSessionActionHandler>;
  positions: (MediaPositionState | undefined)[];
};
declare global {
  interface Window {
    sessionProbe: Probe;
    receiver: HTMLAudioElement;
    mix: MediaStreamTrack;
  }
}

async function mount(page: Page, gapless = false) {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate((gapless) => {
    const handlers: Probe['handlers'] = new Map();
    const positions: Probe['positions'] = [];
    window.sessionProbe = { handlers, positions };
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setPositionState: (state?: MediaPositionState) => positions.push(state),
        setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
          if (action === 'seekforward') throw new DOMException('Unsupported', 'NotSupportedError');
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
    window.player = new window.APlayer({
      gapless,
      loop: 'none',
      preload: 'none',
      audio: ['First', 'Second'].map((name, i) => ({
        name,
        artist: 'Artist',
        album: 'Record',
        cover: '/art.jpg',
        url: `/native-fallback.wav?track=${i}`,
      })),
      container: document.querySelector<HTMLElement>('#player')!,
    });
  }, gapless);
}

test('system metadata changes at the gapless boundary and controls use the playback clock', async ({
  page,
}) => {
  await mount(page, true);
  expect(await page.evaluate(() => navigator.mediaSession.metadata)).toBeNull();
  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');
  expect(
    await page.evaluate(() => {
      const m = navigator.mediaSession.metadata!;
      return [m.title, m.artist, m.album];
    }),
  ).toEqual(['First', 'Artist', 'Record']);
  // The cover is pinned as a blob: copy so the browser never re-downloads it mid-playback.
  const firstArtwork = await page.evaluate(async () => {
    for (;;) {
      const src = navigator.mediaSession.metadata?.artwork[0]?.src ?? '';
      if (src.startsWith('blob:')) {
        const bytes = await (await fetch(src)).text();
        return { src, bytes, title: navigator.mediaSession.metadata?.title };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  expect([firstArtwork.title, firstArtwork.bytes]).toEqual(['First', 'aplayer-test-artwork']);
  // Both recordings fit inside the prefetch window and share the same cover URL.
  // The displayed title follows the audible track and reuses the pinned blob: copy
  // synchronously so the system media card never flashes an empty artwork frame.
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title))
    .toBe('Second');
  expect(
    await page.evaluate(
      (src) => ({
        reused: navigator.mediaSession.metadata?.artwork[0]?.src === src,
        readable: fetch(src).then(
          () => 'readable',
          () => 'revoked',
        ),
      }),
      firstArtwork.src,
    ),
  ).toMatchObject({ reused: true });
  expect(
    await page.evaluate(
      (src) =>
        fetch(src).then(
          () => 'readable',
          () => 'revoked',
        ),
      firstArtwork.src,
    ),
  ).toBe('readable');
  const result = await page.evaluate(() => {
    const p = window.player;
    const { handlers, positions } = window.sessionProbe;
    handlers.get('pause')!({ action: 'pause' });
    handlers.get('seekto')!({ action: 'seekto', seekTime: 1.25 });
    const count = positions.length;
    p.audio.dispatchEvent(new Event('timeupdate'));
    p.audio.dispatchEvent(new Event('timeupdate'));
    return [
      p.paused,
      navigator.mediaSession.playbackState,
      positions.at(-1)?.position,
      count === positions.length,
    ];
  });
  expect(result).toEqual([true, 'paused', 1.25, true]);
  await page.evaluate(() =>
    window.sessionProbe.handlers.get('previoustrack')!({ action: 'previoustrack' }),
  );
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('First');
  await page.evaluate(() => window.sessionProbe.handlers.get('play')!({ action: 'play' }));
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');
  await page.evaluate(() => window.player.audio.dispatchEvent(new Event('waiting')));
  expect(await page.evaluate(() => navigator.mediaSession.playbackState)).toBe('paused');
  await page.evaluate(() => window.player.audio.dispatchEvent(new Event('playing')));
  expect(await page.evaluate(() => navigator.mediaSession.playbackState)).toBe('playing');
});

test('only the active player owns native media actions and destruction clears the session', async ({
  page,
}) => {
  await mount(page);
  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title))
    .toBe('First');
  await page.evaluate(() => {
    const div = document.createElement('div');
    div.id = 'second';
    document.body.append(div);
    window.p = new window.APlayer({
      container: div,
      audio: { name: 'Other', url: '/native-fallback.wav' },
    });
  });
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('First');
  await page.locator('#second .aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title))
    .toBe('Other');
  await page.evaluate(() => window.player.destroy());
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Other');
  await page.evaluate(() => window.sessionProbe.handlers.get('pause')!({ action: 'pause' }));
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe('paused');
  await page.evaluate(() => window.p.list.clear());
  expect(
    await page.evaluate(() => [
      navigator.mediaSession.metadata,
      navigator.mediaSession.playbackState,
      window.sessionProbe.handlers.size,
      window.sessionProbe.positions.at(-1) === undefined,
    ]),
  ).toEqual([null, 'none', 0, true]);
});

test('media session is optional and respects a host-managed session', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    window.player.destroy();
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Host' });
    window.p = new window.APlayer({
      mediaSession: false,
      container: document.querySelector<HTMLElement>('#player')!,
      audio: { name: 'Private', url: '/native-fallback.wav' },
    });
  });
  await page.locator('.aplayer-pic').click();
  await expect.poll(() => page.evaluate(() => window.p.audio.currentTime)).toBeGreaterThan(0);
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Host');
  await page.evaluate(() => {
    window.p.destroy();
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: undefined });
    window.p = new window.APlayer({
      container: document.querySelector<HTMLElement>('#player')!,
      audio: { url: '/native-fallback.wav' },
    });
  });
  await page.locator('.aplayer-pic').click();
  await expect.poll(() => page.evaluate(() => window.p.audio.currentTime)).toBeGreaterThan(0);
});

test('the system media element carries one continuous mix and follows pause and teardown', async ({
  page,
}) => {
  await mount(page, true);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { type: 'auto' },
    });
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      ...descriptor,
      set(value) {
        descriptor.set!.call(this, value);
        if (value instanceof MediaStream) {
          Object.assign(window, { receiver: this, mix: value.getAudioTracks()[0] });
        }
      },
    });
  });
  // Interrupt a pending receiver.play() and immediately start again on the same track.
  await page.evaluate(() => {
    document.querySelector('.aplayer-pic')!.addEventListener(
      'click',
      () => {
        window.player.pause();
        window.player.play();
      },
      { once: true },
    );
  });
  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() =>
      page.evaluate(() => [navigator.mediaSession.metadata?.title, window.player.audio.currentSrc]),
    )
    .toEqual(['First', '/native-fallback.wav?track=0']);
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title))
    .toBe('Second');
  const result = await page.evaluate(async () => {
    const { receiver, mix } = window;
    const category = (navigator as Navigator & { audioSession: { type: string } }).audioSession;
    const audible = !receiver.paused && mix.readyState === 'live' && category.type === 'playback';
    window.player.pause();
    const paused = receiver.paused;
    const resumed = new Promise<void>((resolve) => {
      const off = window.player.on('playing', () => {
        off();
        resolve();
      });
    });
    window.player.play();
    await resumed;
    const sameStream =
      !receiver.paused && (receiver.srcObject as MediaStream).getAudioTracks()[0] === mix;
    window.player.destroy();
    return [audible, paused, sameStream, mix.readyState, receiver.srcObject, category.type];
  });
  expect(result).toEqual([true, true, true, 'ended', null, 'auto']);
});

test('media session fastSeek scrubbing coalesces seeks while keeping system position responsive', async ({
  page,
}) => {
  await mount(page, true);
  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');

  const result = await page.evaluate(async () => {
    const p = window.player;
    const { handlers, positions } = window.sessionProbe;
    const seekto = handlers.get('seekto')!;
    const calls: number[] = [];
    const origSeek = p.seek.bind(p);
    p.seek = (time: number) => {
      calls.push(time);
      return origSeek(time);
    };

    // Rapid scrubbing fires fastSeek: true repeatedly without invoking player.seek yet.
    seekto({ action: 'seekto', seekTime: 0.4, fastSeek: true });
    seekto({ action: 'seekto', seekTime: 0.8, fastSeek: true });
    seekto({ action: 'seekto', seekTime: 1.1, fastSeek: true });
    const midCalls = [...calls];
    const midPosition = positions.at(-1)?.position;

    // Final release (fastSeek: false) commits immediately once.
    seekto({ action: 'seekto', seekTime: 1.2, fastSeek: false });
    const releaseCalls = [...calls];

    // If a platform omits the final non-fastSeek event, the trailing scrub commits automatically,
    // and a matching release right afterwards is deduplicated instead of restarting decode.
    seekto({ action: 'seekto', seekTime: 1.4, fastSeek: true });
    const beforeTimer = [...calls];
    await new Promise((resolve) => setTimeout(resolve, 260));
    const afterTimer = [...calls];
    seekto({ action: 'seekto', seekTime: 1.4, fastSeek: false });
    const afterDedupRelease = [...calls];

    // Back-to-back duplicate non-fastSeek clicks (e.g. macOS Control Center 1-5ms double-fire)
    // only trigger a single seek.
    seekto({ action: 'seekto', seekTime: 0.6, fastSeek: false });
    seekto({ action: 'seekto', seekTime: 0.6, fastSeek: false });
    const afterDoubleClick = [...calls];
    return {
      midCalls,
      midPosition,
      releaseCalls,
      beforeTimer,
      afterTimer,
      afterDedupRelease,
      afterDoubleClick,
    };
  });

  expect(result.midCalls).toEqual([]);
  expect(result.midPosition).toBe(1.1);
  expect(result.releaseCalls).toEqual([1.2]);
  expect(result.beforeTimer).toEqual([1.2]);
  expect(result.afterTimer).toEqual([1.2, 1.4]);
  expect(result.afterDedupRelease).toEqual([1.2, 1.4]);
  expect(result.afterDoubleClick).toEqual([1.2, 1.4, 0.6]);
});

test('gapless track transitions never flash MediaSession paused and fastSeek release never bounces to old position', async ({
  page,
}) => {
  await mount(page, true);
  // Spy on every setter write to playbackState and every setPositionState call.
  await page.evaluate(() => {
    const ms = navigator.mediaSession as MediaSession & {
      _state?: MediaSessionPlaybackState;
      _states?: MediaSessionPlaybackState[];
      _titlePositions?: Array<{ title: string | undefined; pos: number | undefined }>;
    };
    const states: MediaSessionPlaybackState[] = [];
    const titlePositions: Array<{ title: string | undefined; pos: number | undefined }> = [];
    let currentState: MediaSessionPlaybackState = ms.playbackState;
    Object.defineProperty(ms, 'playbackState', {
      configurable: true,
      get: () => currentState,
      set: (v: MediaSessionPlaybackState) => {
        currentState = v;
        states.push(v);
      },
    });
    const origSetPos = ms.setPositionState!.bind(ms);
    ms.setPositionState = (state?: MediaPositionState) => {
      titlePositions.push({ title: ms.metadata?.title, pos: state?.position });
      return origSetPos(state);
    };
    ms._states = states;
    ms._titlePositions = titlePositions;
  });

  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');

  // Record writes strictly across the gapless handoff from First -> Second.
  await page.evaluate(() => {
    const ms = navigator.mediaSession as MediaSession & { _states?: MediaSessionPlaybackState[] };
    ms._states!.length = 0;
  });
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title))
    .toBe('Second');
  const statesAcrossBoundary = await page.evaluate(() => {
    const ms = navigator.mediaSession as MediaSession & { _states?: MediaSessionPlaybackState[] };
    return [...ms._states!];
  });
  expect(statesAcrossBoundary).not.toContain('paused');

  // Verify fastSeek commit from current position (~0.1s) to 1.2s never emits an intermediate bounce back below 1.0s.
  const seekPositions = await page.evaluate(() => {
    const { handlers, positions } = window.sessionProbe;
    const seekto = handlers.get('seekto')!;
    const startIdx = positions.length;
    seekto({ action: 'seekto', seekTime: 1.2, fastSeek: true });
    seekto({ action: 'seekto', seekTime: 1.2, fastSeek: false });
    return positions.slice(startIdx).map((p) => p?.position);
  });
  expect(seekPositions.length).toBeGreaterThan(0);
  expect(seekPositions.every((pos) => typeof pos === 'number' && pos >= 1.15)).toBe(true);
});

test('different-cover gapless transition pre-pins next artwork without blank frame and revokes old blob', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const handlers: Probe['handlers'] = new Map();
    const positions: Probe['positions'] = [];
    const metadataWrites: Array<{ title: string; artworkSrc: string }> = [];
    let currentMeta: MediaMetadata | null = null;
    window.sessionProbe = { handlers, positions };
    (window as unknown as { metadataWrites: typeof metadataWrites }).metadataWrites =
      metadataWrites;
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        get metadata() {
          return currentMeta;
        },
        set metadata(v: MediaMetadata | null) {
          currentMeta = v;
          if (v) metadataWrites.push({ title: v.title, artworkSrc: v.artwork[0]?.src ?? '' });
        },
        playbackState: 'none',
        setPositionState: (state?: MediaPositionState) => positions.push(state),
        setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
    window.player = new window.APlayer({
      gapless: true,
      loop: 'none',
      preload: 'none',
      audio: [
        {
          name: 'One',
          artist: 'A',
          album: 'Alb',
          cover: '/art.jpg?v=1',
          url: '/native-fallback.wav?t=1',
        },
        {
          name: 'Two',
          artist: 'A',
          album: 'Alb',
          cover: '/art.jpg?v=2',
          url: '/native-fallback.wav?t=2',
        },
      ],
      container: document.querySelector<HTMLElement>('#player')!,
    });
  });

  await page.locator('.aplayer-pic').click();
  const firstSrc = await page.evaluate(async () => {
    for (;;) {
      const src = navigator.mediaSession.metadata?.artwork[0]?.src ?? '';
      if (src.startsWith('blob:')) return src;
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Two');

  const check = await page.evaluate(async (oldSrc) => {
    const writes = (
      window as unknown as { metadataWrites: Array<{ title: string; artworkSrc: string }> }
    ).metadataWrites;
    const twoWrites = writes.filter((w) => w.title === 'Two');
    const oldStatus = await fetch(oldSrc).then(
      () => 'readable',
      () => 'revoked',
    );
    const secondSrc = navigator.mediaSession.metadata?.artwork[0]?.src ?? '';
    window.player.destroy();
    const secondAfterDestroy = await fetch(secondSrc).then(
      () => 'readable',
      () => 'revoked',
    );
    return { twoWrites, oldStatus, secondSrc, secondAfterDestroy };
  }, firstSrc);

  // Track Two transitioned directly with a ready blob: artwork (no empty-artwork flash).
  expect(check.twoWrites.length).toBe(1);
  expect(check.twoWrites[0]!.artworkSrc.startsWith('blob:')).toBe(true);
  expect(check.twoWrites[0]!.artworkSrc).not.toBe(firstSrc);
  // The outgoing cover stays pinned as the previous neighbour so skipping back is instant;
  // destroy releases every pinned copy.
  expect(check.oldStatus).toBe('readable');
  expect(check.secondAfterDestroy).toBe('revoked');
  expect(
    await page.evaluate(
      (src) =>
        fetch(src).then(
          () => 'readable',
          () => 'revoked',
        ),
      firstSrc,
    ),
  ).toBe('revoked');
});

test('skipping back keeps the system card playing and republishes the previous cover once', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const handlers: Probe['handlers'] = new Map();
    const positions: Probe['positions'] = [];
    const log: Array<[string, string]> = [];
    let currentMeta: MediaMetadata | null = null;
    let state: MediaSessionPlaybackState = 'none';
    window.sessionProbe = { handlers, positions };
    (window as unknown as { msLog: typeof log }).msLog = log;
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        get metadata() {
          return currentMeta;
        },
        set metadata(v: MediaMetadata | null) {
          currentMeta = v;
          log.push(['meta', v ? `${v.title}|${v.artwork[0]?.src ?? ''}` : '']);
        },
        get playbackState() {
          return state;
        },
        set playbackState(v: MediaSessionPlaybackState) {
          state = v;
          log.push(['state', v]);
        },
        setPositionState: (s?: MediaPositionState) => {
          positions.push(s);
          log.push(['pos', !s ? 'cleared' : Number.isFinite(s.duration) ? 'set' : 'indeterminate']);
        },
        setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
    window.player = new window.APlayer({
      gapless: true,
      loop: 'all',
      preload: 'none',
      audio: ['One', 'Two', 'Three'].map((name, i) => ({
        name,
        artist: 'A',
        album: 'Alb',
        cover: `/art.jpg?prev=${i}`,
        url: `/native-fallback.wav?prev=${i}`,
      })),
      container: document.querySelector<HTMLElement>('#player')!,
    });
  });

  await page.locator('.aplayer-pic').click();
  const oneSrc = await page.evaluate(async () => {
    for (;;) {
      const m = navigator.mediaSession.metadata;
      if (m?.title === 'One' && m.artwork[0]?.src.startsWith('blob:')) return m.artwork[0].src;
      await new Promise((r) => setTimeout(r, 10));
    }
  });

  const result = await page.evaluate(async () => {
    const log = (window as unknown as { msLog: Array<[string, string]> }).msLog;
    window.sessionProbe.handlers.get('nexttrack')!({ action: 'nexttrack' });
    for (;;) {
      const m = navigator.mediaSession.metadata;
      if (m?.title === 'Two' && navigator.mediaSession.playbackState === 'playing') break;
      await new Promise((r) => setTimeout(r, 5));
    }
    log.length = 0;
    window.sessionProbe.handlers.get('previoustrack')!({ action: 'previoustrack' });
    for (;;) {
      const m = navigator.mediaSession.metadata;
      if (
        m?.title === 'One' &&
        navigator.mediaSession.playbackState === 'playing' &&
        !window.player.audio.paused &&
        window.player.audio.currentTime > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    return log.slice();
  });

  const states = result.filter(([k]) => k === 'state').map(([, v]) => v);
  const oneWrites = result.filter(([k, v]) => k === 'meta' && v.startsWith('One|'));
  const indeterminate = result.filter(([k, v]) => k === 'pos' && v !== 'set');
  expect(states).not.toContain('paused');
  expect(oneWrites).toEqual([['meta', `One|${oneSrc}`]]);
  // Returning to an already-loaded track knows its duration immediately: never flash LIVE/cleared.
  expect(indeterminate).toEqual([]);
});

test('non-Safari gapless mode holds a silent 8s carrier across pause and multi-skip without leaking carrier duration', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const handlers: Probe['handlers'] = new Map();
    const positions: Probe['positions'] = [];
    const createdCarriers: HTMLAudioElement[] = [];
    window.sessionProbe = { handlers, positions };
    Object.assign(window, { createdCarriers });
    // Force the non-Safari Chromium path even on WebKit.
    Object.defineProperty(navigator, 'audioSession', { configurable: true, value: undefined });
    const OrigAudio = window.Audio;
    const PatchedAudio = function (this: unknown, src?: string) {
      const el = new OrigAudio(src);
      if (src?.startsWith('blob:')) createdCarriers.push(el);
      return el;
    } as unknown as typeof Audio;
    PatchedAudio.prototype = OrigAudio.prototype;
    window.Audio = PatchedAudio;
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setPositionState: (state?: MediaPositionState) => positions.push(state),
        setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
    window.player = new window.APlayer({
      gapless: true,
      loop: 'all',
      preload: 'none',
      audio: ['One', 'Two', 'Three'].map((name, i) => ({
        name,
        artist: 'A',
        album: 'Alb',
        cover: `/art.jpg?c=${i}`,
        url: `/native-fallback.wav?c=${i}`,
      })),
      container: document.querySelector<HTMLElement>('#player')!,
    });
  });

  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');

  const pausedReport = await page.evaluate(async () => {
    const carriers = (window as unknown as { createdCarriers: HTMLAudioElement[] }).createdCarriers;
    const carrier = carriers[0];
    if (carrier && !(carrier.duration >= 5)) {
      await new Promise<void>((resolve) => {
        carrier.addEventListener('loadedmetadata', () => resolve(), { once: true });
        setTimeout(resolve, 1000);
      });
    }
    const carrierSrc = carrier?.src ?? '';
    const whilePlaying = {
      count: carriers.length,
      loop: carrier?.loop,
      muted: carrier?.muted,
      volume: carrier?.volume,
      duration: carrier?.duration,
      paused: carrier?.paused,
    };

    // Pause, then skip forward twice while paused, then resume via MediaSession.
    window.sessionProbe.handlers.get('pause')!({ action: 'pause' });
    const pausedAfterPause = carrier?.paused;
    window.sessionProbe.handlers.get('nexttrack')!({ action: 'nexttrack' });
    const afterSkip1 = {
      title: navigator.mediaSession.metadata?.title,
      state: navigator.mediaSession.playbackState,
      pos: window.sessionProbe.positions.at(-1),
      carrierPaused: carrier?.paused,
      carrierSrcPresent: carrier?.src === carrierSrc,
    };
    window.sessionProbe.handlers.get('nexttrack')!({ action: 'nexttrack' });
    const afterSkip2 = {
      title: navigator.mediaSession.metadata?.title,
      state: navigator.mediaSession.playbackState,
      pos: window.sessionProbe.positions.at(-1),
      carrierPaused: carrier?.paused,
      carrierSrcPresent: carrier?.src === carrierSrc,
    };

    window.sessionProbe.handlers.get('play')!({ action: 'play' });
    for (let i = 0; i < 100; i++) {
      if (navigator.mediaSession.playbackState === 'playing') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const resumedState = navigator.mediaSession.playbackState;
    const resumedTitle = navigator.mediaSession.metadata?.title;

    window.player.destroy();
    const revokedAfterDestroy = await fetch(carrierSrc).then(
      () => 'readable',
      () => 'revoked',
    );
    return {
      whilePlaying,
      pausedAfterPause,
      afterSkip1,
      afterSkip2,
      resumedState,
      resumedTitle,
      revokedAfterDestroy,
    };
  });

  expect(pausedReport.whilePlaying.count).toBe(1);
  expect(pausedReport.whilePlaying.loop).toBe(true);
  expect(pausedReport.whilePlaying.muted).toBe(false);
  expect(pausedReport.whilePlaying.volume).toBe(1);
  expect(pausedReport.whilePlaying.duration).toBeGreaterThanOrEqual(5);
  expect(pausedReport.pausedAfterPause).toBe(true);
  expect(pausedReport.afterSkip1.title).toBe('Two');
  expect(pausedReport.afterSkip1.state).toBe('paused');
  expect(pausedReport.afterSkip1.pos?.duration).toBe(2);
  expect(pausedReport.afterSkip1.carrierPaused).toBe(true);
  expect(pausedReport.afterSkip1.carrierSrcPresent).toBe(true);
  expect(pausedReport.afterSkip2.title).toBe('Three');
  expect(pausedReport.afterSkip2.state).toBe('paused');
  expect(pausedReport.afterSkip2.pos?.duration).toBe(Number.POSITIVE_INFINITY);
  expect(pausedReport.afterSkip2.carrierPaused).toBe(true);
  expect(pausedReport.afterSkip2.carrierSrcPresent).toBe(true);
  expect(pausedReport.resumedState).toBe('playing');
  expect(pausedReport.resumedTitle).toBe('Three');
  expect(pausedReport.revokedAfterDestroy).toBe('revoked');
});

test('playOnSkip starts playback automatically when skipping tracks while paused', async ({
  page,
}) => {
  await page.goto('/');
  await page.addScriptTag({ url: '/APlayer.min.js' });
  await page.evaluate(() => {
    const handlers: Probe['handlers'] = new Map();
    const positions: Probe['positions'] = [];
    window.sessionProbe = { handlers, positions };
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setPositionState: (state?: MediaPositionState) => positions.push(state),
        setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
    window.player = new window.APlayer({
      gapless: true,
      playOnSkip: true,
      loop: 'all',
      preload: 'none',
      audio: ['One', 'Two', 'Three'].map((name, i) => ({
        name,
        artist: 'A',
        album: 'Alb',
        cover: `/art.jpg?pos=${i}`,
        url: `/native-fallback.wav?pos=${i}`,
      })),
      container: document.querySelector<HTMLElement>('#player')!,
    });
  });

  await page.locator('.aplayer-pic').click();
  await expect
    .poll(() => page.evaluate(() => navigator.mediaSession.playbackState))
    .toBe('playing');

  // Pause, then trigger MediaSession nexttrack -> should switch to Two AND start playing.
  await page.evaluate(() => window.sessionProbe.handlers.get('pause')!({ action: 'pause' }));
  await expect.poll(() => page.evaluate(() => window.player.paused)).toBe(true);
  await page.evaluate(() =>
    window.sessionProbe.handlers.get('nexttrack')!({ action: 'nexttrack' }),
  );
  await expect
    .poll(() =>
      page.evaluate(() => ({
        title: navigator.mediaSession.metadata?.title,
        pb: navigator.mediaSession.playbackState,
        paused: window.player.paused,
      })),
    )
    .toEqual({ title: 'Two', pb: 'playing', paused: false });

  // Pause again, then trigger previoustrack -> should switch back to One AND start playing.
  await page.evaluate(() => window.sessionProbe.handlers.get('pause')!({ action: 'pause' }));
  await expect.poll(() => page.evaluate(() => window.player.paused)).toBe(true);
  await page.evaluate(() =>
    window.sessionProbe.handlers.get('previoustrack')!({ action: 'previoustrack' }),
  );
  await expect
    .poll(() =>
      page.evaluate(() => ({
        title: navigator.mediaSession.metadata?.title,
        pb: navigator.mediaSession.playbackState,
        paused: window.player.paused,
      })),
    )
    .toEqual({ title: 'One', pb: 'playing', paused: false });
});
