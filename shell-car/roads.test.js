import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseNames, distanceToPiece, roadAt, uprightAngle } from './roads.js';
import { destination } from './model.js';

const HERE = { lat: 34.05, lon: -118.3 };
/** A road through the point `off` metres east or north of HERE. */
function road(text, bearing, off = 0, cls = 'secondary') {
  const mid = destination(HERE.lat, HERE.lon, bearing + 90, off);
  const a = destination(mid.lat, mid.lon, bearing + 180, 120);
  const b = destination(mid.lat, mid.lon, bearing, 120);
  return { text, cls, a: [a.lat, a.lon], b: [b.lat, b.lon] };
}

test('distanceToPiece: to the line, and past its ends to the end', () => {
  const p = road('MAIN ST', 0, 10);
  assert.ok(Math.abs(distanceToPiece(p, HERE.lat, HERE.lon) - 10) < 0.2);
  const past = destination(p.b[0], p.b[1], 0, 50);
  assert.ok(Math.abs(distanceToPiece(p, past.lat, past.lon) - 50) < 0.5);
});

test('the road being driven runs along the course, not across it', () => {
  const pieces = [road('MAIN ST', 0, 6), road('1ST AVE', 90, 0)];
  assert.equal(roadAt(pieces, { ...HERE, heading: 4 }), 'MAIN ST');
  assert.equal(roadAt(pieces, { ...HERE, heading: 184 }), 'MAIN ST');
  assert.equal(roadAt(pieces, { ...HERE, heading: 91 }), '1ST AVE');
  assert.equal(roadAt([road('FAR ST', 0, 60)], { ...HERE, heading: 0 }), null);
});

test('a parallel road a little nearer does not take over, a clear one does', () => {
  const pieces = [road('FREEWAY', 0, 9), road('FRONTAGE RD', 0, 4)];
  assert.equal(roadAt(pieces, { ...HERE, heading: 0 }, 'FREEWAY'), 'FREEWAY');
  assert.equal(roadAt(pieces, { ...HERE, heading: 0 }), 'FRONTAGE RD');
  assert.equal(
    roadAt(
      [road('FREEWAY', 0, 18), road('FRONTAGE RD', 0, 1)],
      { ...HERE, heading: 0 },
      'FREEWAY',
    ),
    'FRONTAGE RD',
  );
});

const name = (text, x, y, o = {}) => ({
  key: `${text}${x}`,
  text,
  rank: 1,
  x,
  y,
  angle: 0,
  w: 80,
  near: 0.2,
  kept: false,
  ...o,
});

test('chooseNames: bigger roads first, none overlapping, a name once per stretch', () => {
  const got = chooseNames(
    [
      name('SIDE ST', 100, 100),
      name('BIG BLVD', 110, 104, { rank: 4 }),
      name('BIG BLVD', 200, 200, { rank: 4 }),
      name('BIG BLVD', 600, 200, { rank: 4 }),
      name('OTHER ST', 300, 300),
    ],
    {},
  );
  assert.deepEqual(
    got.map((c) => `${c.text}@${c.x}`),
    ['BIG BLVD@110', 'BIG BLVD@600', 'OTHER ST@300'],
  );
});

test('chooseNames: stays clear of the vehicle, keeps what is shown, caps the count', () => {
  const clear = [[80, 80, 120, 120]];
  assert.deepEqual(chooseNames([name('MAIN ST', 100, 100)], { clear }), []);
  const kept = chooseNames(
    [name('NEW ST', 100, 100, { rank: 3 }), name('OLD ST', 104, 100, { kept: true })],
    {},
  );
  assert.deepEqual(
    kept.map((c) => c.text),
    ['OLD ST'],
  );
  const many = Array.from({ length: 30 }, (_, i) => name(`S${i}`, 100, i * 40));
  assert.equal(chooseNames(many, { max: 5 }).length, 5);
});

test('uprightAngle never leaves a name upside down', () => {
  for (let a = -Math.PI; a <= Math.PI; a += 0.1) {
    const u = uprightAngle(a);
    assert.ok(u > -Math.PI / 2 - 1e-9 && u <= Math.PI / 2 + 1e-9, `${a} -> ${u}`);
    assert.ok(Math.abs(Math.sin(u - a)) < 1e-9, 'same line');
  }
});
