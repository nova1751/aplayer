import assert from 'node:assert/strict';
import { test } from 'node:test';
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
