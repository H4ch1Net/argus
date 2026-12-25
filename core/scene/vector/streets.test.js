import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PIECE_M, signName, streetPieces } from './streets.js';

test('signName writes a street as its sign does', () => {
  assert.equal(signName('West Beverly Boulevard'), 'W BEVERLY BLVD');
  assert.equal(signName('Main Street'), 'MAIN ST');
  assert.equal(signName('17th Street Northwest'), '17TH ST NW');
  assert.equal(signName('Avenue of the Stars'), 'AVENUE OF THE STARS');
  assert.equal(signName('North Street'), 'NORTH ST');
  assert.equal(signName('Broadway'), 'BROADWAY');
  assert.equal(signName('Karl-Marx-Allee'), 'KARL-MARX-ALLEE');
  assert.equal(signName(null), '');
});

const line = (props, ...pts) => ({ type: 2, props, parts: [pts], bbox: [0, 0, 1, 1] });

test('streetPieces: straight named pieces, cut short, highways by number', () => {
  const tile = {
    transportation_name: {
      extent: 4096,
      features: [
        line({ class: 'secondary', name: 'Main Street' }, 0, 2048, 4096, 2048),
        line(
          { class: 'motorway', name: 'Santa Monica Freeway', ref: 'I 10;US 66' },
          0,
          0,
          0,
          500,
        ),
        line({ class: 'path', name: 'Trail' }, 0, 0, 900, 900),
        line({ class: 'minor' }, 0, 0, 900, 900),
      ],
    },
  };
  const got = streetPieces(tile, 2805, 6542);
  const main = got.filter((p) => p.text === 'MAIN ST');
  // The tile is about two kilometres wide here.
  assert.ok(main.length >= 7 && main.length <= 9, String(main.length));
  assert.ok(main.every((p) => p.m <= PIECE_M && !p.shield));
  const total = main.reduce((a, p) => a + p.m, 0);
  assert.ok(total > 1900 && total < 2150, String(total));
  assert.ok(main.every((p) => Math.abs(p.a[0] - p.b[0]) < 1e-9 && p.b[1] > p.a[1]));
  const road = got.filter((p) => p.shield);
  assert.ok(road.length && road.every((p) => p.text === 'I 10'));
  assert.equal(got.length, main.length + road.length);
  assert.deepEqual(streetPieces(null, 0, 0), []);
});
