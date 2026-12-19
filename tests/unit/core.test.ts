import assert from 'node:assert/strict';
import { test } from 'node:test';
import Bar from '../../src/core/bar.ts';
import Events from '../../src/core/events.ts';
import { normalizeTracks } from '../../src/core/options.ts';
import utils from '../../src/core/utils.ts';

test('legacy track aliases normalize without modifying frozen input', () => {
  const input = Object.freeze({ title: 'Overture', author: 'Quartet', pic: '/cover', url: '/1' });
  const [track] = normalizeTracks(Object.freeze([input]));
  assert.deepEqual(track, {
    ...input,
    name: 'Overture',
    artist: 'Quartet',
    cover: '/cover',
    type: 'normal',
  });
  track.name = 'Edited';
  assert.equal(input.title, 'Overture');
  assert.deepEqual(normalizeTracks(), []);
});

test('current metadata takes precedence over aliases for a single track', () => {
  const [track] = normalizeTracks({
    url: '/1',
    title: 'Old',
    name: 'New',
    artist: 'New artist',
    author: 'Old artist',
  });
  assert.equal(track.name, 'New');
  assert.equal(track.artist, 'New artist');
});

test('clearing subscriptions and calling an old unsubscribe leave later listeners intact', () => {
  const events = new Events();
  const indices: number[] = [];
  const record = ({ index }: { index: number }) => {
    indices.push(index);
  };
  const unsubscribe = events.on('listswitch', record);
  events.trigger('listswitch', { index: 1 });
  events.clear();
  events.on('listswitch', record);
  unsubscribe();
  unsubscribe();
  events.trigger('listswitch', { index: 2 });
  assert.deepEqual(indices, [1, 2]);
});

test('timestamps cover unknown durations, live streams and hour-long recordings', () => {
  assert.deepEqual([NaN, Infinity, 59.99, 3600].map(utils.secondToTime), [
    '00:00',
    'LIVE',
    '00:59',
    '01:00:00',
  ]);
});

test('shuffle returns each index exactly once, including empty and single-track queues', () => {
  for (const length of [0, 1, 30]) {
    assert.deepEqual(
      utils.randomOrder(length).sort((a, b) => a - b),
      Array.from({ length }, (_, i) => i),
    );
  }
});

test('Bar snaps loaded transitions on resets, splits, merges, and shrinks while animating monotonic growth', () => {
  const transitions: string[] = [];
  let reflows = 0;
  const makeEl = () => {
    let transition = '';
    const el = {
      className: '',
      style: {
        left: '',
        width: '',
        height: '',
        get transition() {
          return transition;
        },
        set transition(v: string) {
          transition = v;
          transitions.push(v);
        },
      },
      get offsetWidth() {
        reflows++;
        return 100;
      },
      parentNode: null as unknown,
      nextSibling: null as unknown,
      remove() {
        const idx = children.indexOf(el);
        if (idx >= 0) children.splice(idx, 1);
      },
    };
    return el;
  };
  const loaded = makeEl();
  const children = [loaded];
  const parent = {
    insertBefore(node: ReturnType<typeof makeEl>) {
      node.parentNode = parent;
      children.push(node);
    },
  };
  loaded.parentNode = parent;
  const origDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { createElement: () => makeEl() };
  try {
    const bar = new Bar({
      loaded: loaded as unknown as HTMLElement,
      played: makeEl() as unknown as HTMLElement,
      volume: makeEl() as unknown as HTMLElement,
    });
    assert.equal(bar.get('loaded', 'width'), 0);

    // 1. Initial range from empty snaps cleanly (no slide-in from stale track width).
    bar.setLoadedRanges([[0, 0.2]]);
    assert.equal(reflows, 1);
    assert.equal(loaded.style.width, '20%');
    assert.equal(loaded.style.transition, '');

    // 2. Monotonic forward extension keeps smooth CSS transition (no snap/reflow).
    transitions.length = 0;
    bar.setLoadedRanges([[0, 0.5]]);
    assert.equal(reflows, 1);
    assert.deepEqual(transitions, []);
    assert.equal(loaded.style.width, '50%');

    // 3. Splitting into two sparse segments snaps both bars.
    bar.setLoadedRanges([
      [0, 0.1],
      [0.4, 1],
    ]);
    assert.equal(reflows, 2);
    assert.equal(children.length, 2);
    assert.equal(loaded.style.width, '10%');
    assert.equal(children[1].style.left, '40%');
    assert.equal(children[1].style.width, '60%');

    // 4. Merging two segments back into [0, 1] snaps cleanly so the right half never vanishes & re-slides.
    bar.setLoadedRanges([[0, 1]]);
    assert.equal(reflows, 3);
    assert.equal(children.length, 1);
    assert.equal(loaded.style.left, '');
    assert.equal(loaded.style.width, '100%');

    // 5. Track-switch reset snaps immediately to 0%.
    bar.setLoadedRanges([]);
    assert.equal(reflows, 4);
    assert.equal(loaded.style.width, '0%');
  } finally {
    if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDoc;
  }
});
