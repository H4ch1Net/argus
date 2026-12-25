import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMotion, COAST_S } from './motion.js';
import { angleDelta, destination, distanceM } from './model.js';
import { indexRoute, locateOnRoute } from './nav.js';

const START = { lat: 34.05, lon: -118.3 };

/** A seeded noise source in [-0.5, 0.5]. */
function noise(seed = 7) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5;
}

/**
 * Drive `truth(s)` -> { lat, lon, heading, speed } for `secs`, a fix a second
 * (noisy, 250 ms late), a frame every 1/60 s; `each` sees every frame.
 */
function drive(m, truth, secs, each, { late = 0.25, jitter = 4, route = null } = {}) {
  const rnd = noise();
  let next = 0;
  let hint = 0;
  for (let i = 0; i <= secs * 60; i += 1) {
    const s = i / 60;
    if (s >= next) {
      const p = truth(Math.max(0, s - late));
      const off = destination(p.lat, p.lon, rnd() * 360, Math.abs(rnd()) * jitter);
      // GPS course is a few degrees off on the move; standing, the shell holds it.
      const heading = p.heading + (p.speed > 1 ? rnd() * 6 : 0);
      const f = { ...p, ...off, heading, t: (s - late) * 1000 };
      m.fix(f);
      if (route) {
        const at = locateOnRoute(route, f.lat, f.lon, hint);
        hint = at.index;
        m.route(route, at.along, f.t, at.off);
      }
      next += 1;
    }
    each(m.at(s * 1000), truth(s), s);
  }
}

const straight = (v) => (s) => ({
  ...destination(START.lat, START.lon, 90, v(s).d),
  heading: 90,
  speed: v(s).v,
});
const cruise = straight((s) => ({ d: 14 * s, v: 14 }));

test('nothing to show before a fix; the first one is taken as it is', () => {
  const m = createMotion();
  assert.equal(m.at(0), null);
  m.fix({ ...START, heading: 90, speed: 0, t: 0 });
  assert.deepEqual(
    [m.at(10).lat, m.at(10).lon, m.at(10).heading],
    [START.lat, START.lon, 90],
  );
});

test('at speed the arrow advances evenly: no jumps, never back, close to the truth', () => {
  const m = createMotion();
  let last = null;
  let worst = 0;
  let back = 0;
  drive(m, cruise, 30, (p, t, s) => {
    if (last && s > 3) {
      const step = distanceM(last.lat, last.lon, p.lat, p.lon);
      worst = Math.max(worst, step);
      if (p.lon < last.lon - 1e-9) back += 1;
      assert.ok(distanceM(p.lat, p.lon, t.lat, t.lon) < 5, `off by too much at ${s}`);
    }
    last = p;
  });
  // 14 m/s is 0.23 m a frame; a fix metres away must not show as a leap.
  assert.ok(worst < 0.4, `largest step ${worst}`);
  assert.equal(back, 0);
});

test('the GPS course wavers a few degrees: the map does not sway with it', () => {
  const m = createMotion();
  let lo = 999;
  let hi = -999;
  drive(m, cruise, 40, (p, _t, s) => {
    if (s < 5) return;
    lo = Math.min(lo, p.heading);
    hi = Math.max(hi, p.heading);
  });
  // The fixes themselves waver over 6 degrees.
  assert.ok(hi - lo < 3.2, `swayed ${hi - lo} degrees`);
});

test('braking to a stop: it stops, and does not roll back', () => {
  const m = createMotion();
  const stop = straight((s) => {
    if (s < 10) return { d: 14 * s, v: 14 };
    const b = Math.min(3.5, s - 10);
    return { d: 140 + 14 * b - 2 * b * b, v: 14 - 4 * b };
  });
  let last = null;
  let back = 0;
  let end = null;
  drive(m, stop, 22, (p, t, s) => {
    if (last && s > 3) back = Math.max(back, last.lon - p.lon);
    last = p;
    end = { p, t };
  });
  assert.ok(back * 92_000 < 0.05, `rolled back ${back * 92_000} m in a frame`);
  assert.ok(distanceM(end.p.lat, end.p.lon, end.t.lat, end.t.lon) < 11);
  m.fix({ ...end.t, t: 23_000 });
  for (let t = 22_000; t < 26_000; t += 16) m.at(t);
  assert.equal(m.moving(26_000), false);
});

test('a street corner: the heading swings through smoothly, in about a second', () => {
  const m = createMotion();
  // North to east over two seconds at 6 m/s.
  const turnAt = (s) => {
    const h = s < 5 ? 0 : s > 7 ? 90 : (s - 5) * 45;
    return h;
  };
  let p0 = { ...START };
  const path = [];
  for (let i = 0; i <= 15 * 60; i += 1) {
    path.push({ ...p0, heading: turnAt(i / 60), speed: 6 });
    p0 = destination(p0.lat, p0.lon, turnAt(i / 60), 6 / 60);
  }
  const at = (s) => path[Math.min(path.length - 1, Math.round(s * 60))];
  let last = null;
  let worst = 0;
  drive(m, at, 14, (p, t, s) => {
    if (last && s > 2)
      worst = Math.max(worst, Math.abs(angleDelta(last.heading, p.heading)));
    // Never far behind the turn, nor swinging past it.
    if (s > 2) assert.ok(Math.abs(angleDelta(p.heading, t.heading)) < 50, `at ${s}`);
    if (s > 9) assert.ok(Math.abs(angleDelta(p.heading, t.heading)) < 8);
    last = p;
  });
  assert.ok(worst < 3, `turned ${worst} degrees in a frame`);
});

test('on a route the arrow stays on the line, round its corners', () => {
  const m = createMotion();
  const corner = destination(START.lat, START.lon, 0, 150);
  const end = destination(corner.lat, corner.lon, 90, 400);
  const ix = indexRoute([
    [START.lon, START.lat],
    [corner.lon, corner.lat],
    [end.lon, end.lat],
  ]);
  const truth = (s) => {
    const d = 12 * s;
    return d < 150
      ? { ...destination(START.lat, START.lon, 0, d), heading: 0, speed: 12 }
      : {
          ...destination(corner.lat, corner.lon, 90, d - 150),
          heading: 90,
          speed: 12,
        };
  };
  let last = -1;
  drive(
    m,
    truth,
    30,
    (p, _t, s) => {
      if (s < 2) return;
      const on = locateOnRoute(ix, p.lat, p.lon, 0);
      assert.ok(on.off < 0.2, `off the line by ${on.off} m`);
      assert.ok(p.along >= last - 1e-6, 'went back along the route');
      last = p.along;
    },
    { route: ix },
  );
});

test('fixes stop: the open map coasts briefly, a route carries on through a tunnel', () => {
  const m = createMotion();
  for (let s = 0; s <= 5; s += 1) {
    m.fix({ ...cruise(s), t: s * 1000 });
    for (let i = 0; i < 60; i += 1) m.at(s * 1000 + i * 16);
  }
  let p = null;
  for (let t = 6000; t < 15_000; t += 16) p = m.at(t);
  const far = distanceM(cruise(5).lat, cruise(5).lon, p.lat, p.lon);
  assert.ok(far > 14 * COAST_S && far < 14 * (COAST_S + 1.5), `coasted ${far} m`);
  assert.equal(m.moving(15_000), false);

  const line = indexRoute([
    [START.lon, START.lat],
    [cruise(100).lon, cruise(100).lat],
  ]);
  const r = createMotion();
  r.fix({ ...cruise(5), t: 5000 });
  r.route(line, 70, 5000, 0);
  for (let t = 5000; t < 15_000; t += 16) p = r.at(t);
  assert.ok(Math.abs(p.along - 14 * 15) < 8, `tunnel: at ${p.along} m`);
});

test('a real discrepancy (a tunnel exit, a ferry) moves the arrow at once', () => {
  const m = createMotion();
  m.fix({ ...START, heading: 0, speed: 10, t: 0 });
  m.at(0);
  const far = destination(START.lat, START.lon, 0, 900);
  m.fix({ ...far, heading: 0, speed: 10, t: 1000 });
  const p = m.at(1016);
  assert.ok(distanceM(p.lat, p.lon, far.lat, far.lon) < 2);
});
