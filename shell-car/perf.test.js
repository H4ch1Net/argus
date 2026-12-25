import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerf } from './perf.js';

function scene() {
  const on = { pre: [], post: [] };
  return {
    preUpdate: { addEventListener: (f) => on.pre.push(f) },
    postRender: { addEventListener: (f) => on.post.push(f) },
    tick: () => on.pre.forEach((f) => f()),
    draw: () => on.post.forEach((f) => f()),
  };
}

test('perf sums up a stretch of driving: frames, late ones, touch to frame', () => {
  let t = 1000;
  let moving = true;
  const s = scene();
  const perf = createPerf(s, {
    active: () => moving,
    asked: () => 30,
    held: () => false,
    now: () => t,
  });
  assert.equal(perf.report(t), null);
  for (let i = 0; i < 960; i += 1) {
    s.tick();
    if (i % 2 === 0) s.draw();
    if (i === 400) perf.input();
    t += 1000 / 60;
  }
  t += 200; // one stall
  s.draw();
  const r = perf.report(t);
  assert.ok(Math.abs(r.fps - 30) <= 1, `fps ${r.fps}`);
  assert.ok(Math.abs(r.asked - 30) <= 1, `asked ${r.asked}`);
  assert.ok(Math.abs(r.display - 60) <= 1, `display ${r.display}`);
  assert.equal(r.late, 1);
  assert.ok(r.worstMs >= 200);
  assert.ok(r.touchMs > 0 && r.touchMs <= 34, `touch ${r.touchMs}`);
  assert.deepEqual(perf.last(), r);

  // A short stretch before a stop says nothing.
  s.draw();
  t += 3000;
  moving = false;
  s.draw();
  assert.equal(perf.report(t), null);
});
