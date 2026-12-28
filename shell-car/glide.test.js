import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlide } from './glide.js';

/** Run frames at 60 a second against steps at the given times. */
function run(steps, { ms = 1500, fling = null } = {}) {
  const g = createGlide();
  const frames = [];
  let i = 0;
  for (let t = 0; t <= ms; t += 1000 / 60) {
    while (i < steps.length && steps[i][0] <= t) {
      g.drag(steps[i][1], 0, steps[i][0]);
      i += 1;
    }
    if (fling && t >= fling[0]) {
      g.fling(fling[1], 0);
      fling = null;
    }
    frames.push({ t, dx: g.active ? g.step(t).dx : 0 });
  }
  return { frames, g };
}
const sum = (f) => f.reduce((a, x) => a + x.dx, 0);

test('uneven steps of a steady finger come out as steady movement', () => {
  const steps = [];
  let t = 0;
  let k = 0;
  while (t < 1000) {
    const gap = [33, 21, 45, 33, 66, 4, 30][(k += 1) % 7];
    t += gap;
    steps.push([t, gap * 0.4]); // 400 px/s
  }
  const { frames } = run(steps);
  const mid = frames.filter((f) => f.t > 250 && f.t < 950).map((f) => f.dx);
  const mean = mid.reduce((a, b) => a + b, 0) / mid.length;
  const sd = Math.sqrt(mid.reduce((a, b) => a + (b - mean) ** 2, 0) / mid.length);
  assert.ok(Math.abs(mean - 400 / 60) < 1, String(mean));
  assert.ok(sd / mean < 0.4, `uneven by ${Math.round((100 * sd) / mean)} %`);
  assert.equal(mid.filter((d) => d < mean * 0.15).length, 0, 'never stands still');
});

test('nothing is lost or added while the finger is down, and it soon catches up', () => {
  const steps = Array.from({ length: 20 }, (_, i) => [33 * (i + 1), i < 17 ? 3 : 0.5]);
  const { frames, g } = run(steps, { ms: 900 });
  assert.ok(Math.abs(sum(frames) - sum(steps.map(([, dx]) => ({ dx })))) < 1e-6);
  assert.equal(g.active, false);
  const by = frames.filter((f) => f.t <= 17 * 33 + 60);
  assert.ok(sum(by) >= 50, 'no more than about a step behind');
});

test('a flick rolls on and slows to a stop, said by the host or not', () => {
  const steps = Array.from({ length: 10 }, (_, i) => [33 * (i + 1), 600 * 0.033]);
  for (const fling of [null, [350, 600]]) {
    const { frames, g } = run(steps, { ms: 3000, fling });
    const rolled = sum(frames) - 10 * 600 * 0.033;
    assert.ok(rolled > 150 && rolled < 260, String(rolled));
    const tail = frames.filter((f) => f.t > 520).map((f) => f.dx);
    for (let i = 1; i < tail.length; i += 1) assert.ok(tail[i] <= tail[i - 1] + 1e-9);
    assert.equal(g.active, false);
  }
});

test('a slow drag just ends; a touch stops a rolling map', () => {
  const slow = run(
    Array.from({ length: 10 }, (_, i) => [33 * (i + 1), 2]),
    { ms: 900 },
  );
  assert.ok(Math.abs(sum(slow.frames) - 20) < 1e-6);
  const g = createGlide();
  g.fling(1000, 0);
  g.step(0);
  assert.ok(g.step(16).dx > 5);
  g.drag(0, 0, 20);
  assert.equal(g.step(32).dx, 0);
});

test('a pinch adds up to its factor', () => {
  const g = createGlide();
  let f = 1;
  for (let i = 0; i < 5; i += 1) g.pinch(1.1, i * 33);
  for (let t = 132; t < 400; t += 16) f *= g.step(t).zoom;
  assert.ok(Math.abs(f - 1.1 ** 5) < 1e-9);
});
