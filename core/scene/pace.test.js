import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPace, frameDue } from './pace.js';

/** The gaps between drawn frames of a display at `hz` (its frames `early` ms early). */
function gaps(hz, fps, early = 0.05) {
  const out = [];
  let last = 0;
  for (let i = 1; i < 400; i += 1) {
    const t = i * (1000 / hz - early / 10) + (i % 3) * 0.02;
    if (!frameDue(t - last, fps)) continue;
    out.push(Math.round(t - last));
    last = t;
  }
  return new Set(out);
}

test('a capped rate is drawn evenly, whatever the display', () => {
  assert.deepEqual([...gaps(60, 30)], [33]);
  assert.deepEqual([...gaps(120, 30)], [33]);
  assert.deepEqual([...gaps(120, 60)], [17]);
  assert.deepEqual([...gaps(60, 60)], [17]);
  assert.deepEqual([...gaps(60, 20)], [50]);
  assert.equal(frameDue(0.1, 0), true, 'no cap');
  assert.equal(frameDue(0.1, undefined), true);
});

test('createPace gives up 60 where the phone cannot hold it, and tries again later', () => {
  let t = 0;
  const pace = createPace({ now: () => t });
  for (let i = 0; i < 200; i += 1) pace.sample(17, 60);
  assert.equal(pace.limit(60), 60);
  // A few late frames are not a trend; a steady 30 ms is.
  for (let i = 0; i < 90; i += 1) pace.sample(i % 5 ? 17 : 40, 60);
  assert.equal(pace.limit(60), 60);
  for (let i = 0; i < 180; i += 1) pace.sample(30, 60);
  assert.equal(pace.limit(60), 30);
  assert.equal(pace.limit(20), 20);
  t += 61_000;
  assert.equal(pace.limit(60), 60);
});
