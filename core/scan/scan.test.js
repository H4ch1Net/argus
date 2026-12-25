import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scanReach,
  within,
  exposureAt,
  camerasAlong,
  nextHop,
  bearingDeg,
  angleApart,
} from './model.js';
import { createNodeIndex, levelFor, sectorOf } from './nodeIndex.js';
import { tilesAlong } from '../layers/overpass/tiles.js';
import { nodeKindOf } from '../layers/citynodes/kinds.js';
import { parseCityNodes, cityNodesQuery } from '../layers/citynodes/parse.js';
import { describeCityNode, voltageLabel } from '../layers/citynodes/format.js';

const AT = { lat: 34.05, lon: -118.25 };
const M = 1 / 111_195; // a metre in degrees of latitude
const cam = (id, lat, lon, tags = {}, kind = 'fixed') => ({
  id,
  position: { latitude: lat, longitude: lon },
  meta: { kind, tags },
});

test('a scan follows the view, and only close ones ask for city data', () => {
  assert.deepEqual(scanReach(2), { city: true, radiusM: 900 });
  assert.equal(scanReach(0.1).radiusM, 800);
  assert.equal(scanReach(20).radiusM, 2000);
  assert.equal(scanReach(400).city, false);
  assert.equal(scanReach(Infinity).radiusM, 2_000_000);
});

test('bearings', () => {
  assert.ok(Math.abs(bearingDeg(AT, { lat: 34.05, lon: -118.2 }) - 90) < 0.1);
  assert.equal(angleApart(350, 10), 20);
  assert.equal(angleApart(90, 270), 180);
});

test('within keeps what the pulse reaches, nearest first', () => {
  const e = [200, 50, 900].map((d) => ({
    key: 'x',
    n: cam(String(d), AT.lat + d * M, AT.lon),
  }));
  const r = within([...e, { key: 'x', n: {} }], AT, 500);
  assert.deepEqual(
    r.map((x) => x.n.id),
    ['50', '200'],
  );
});

test('exposure counts only cameras whose mapped cone covers the spot', () => {
  const north = AT.lat + 40 * M;
  const cams = [
    cam('faces', north, AT.lon, { 'camera:direction': '180' }),
    cam('away', north, AT.lon, { 'camera:direction': '0' }),
    cam('unknown', north, AT.lon),
    cam('alpr', AT.lat + 300 * M, AT.lon, { direction: '180' }, 'alpr'),
    cam('guard', north, AT.lon, {}, 'guard'),
    cam('far', AT.lat + 5000 * M, AT.lon, { direction: '180' }),
  ];
  const r = exposureAt(cams, AT);
  assert.equal(r.facing, 1);
  assert.equal(r.maybe, 1);
  assert.equal(r.near, 4);
  assert.equal(r.alpr, 1);
  assert.equal(r.level, 'MEDIUM');
  assert.equal(exposureAt([], AT).level, 'NONE MAPPED');
});

test('cameras along a route: each one once, plate readers apart', () => {
  const line = [
    [AT.lon, AT.lat],
    [AT.lon, AT.lat + 1000 * M],
  ];
  const cams = [
    cam('a', AT.lat + 100 * M, AT.lon),
    cam('b', AT.lat + 100 * M, AT.lon), // the same pole
    cam('c', AT.lat + 700 * M, AT.lon + 20 * M, {}, 'alpr'),
    cam('d', AT.lat + 500 * M, AT.lon + 200 * M),
    cam('e', AT.lat + 500 * M, AT.lon, {}, 'acoustic'),
  ];
  assert.deepEqual(camerasAlong(line, cams), { cameras: 3, alpr: 1 });
});

test('a hop goes the way it is asked, and skips the ones seen', () => {
  const cams = [
    { id: 'n', lat: AT.lat + 500 * M, lon: AT.lon },
    { id: 's', lat: AT.lat - 300 * M, lon: AT.lon },
    { id: 'n2', lat: AT.lat + 900 * M, lon: AT.lon },
  ];
  assert.equal(nextHop(cams, AT).id, 's');
  assert.equal(nextHop(cams, AT, { bearing: 0 }).id, 'n');
  assert.equal(nextHop(cams, AT, { bearing: 0, skip: new Set(['n']) }).id, 'n2');
  assert.equal(nextHop(cams, AT, { bearing: 90 }), null);
});

test('city nodes: kinds from tags, plain towers left out', () => {
  assert.equal(nodeKindOf({ man_made: 'mast', 'tower:type': 'communication' }), 'radio');
  assert.equal(
    nodeKindOf({ building: 'yes', 'communication:mobile_phone': 'yes' }),
    'radio',
  );
  assert.equal(nodeKindOf({ 'communication:mobile_phone': 'no' }), null);
  assert.equal(nodeKindOf({ man_made: 'tower' }), null);
  assert.equal(nodeKindOf({ power: 'substation' }), 'substation');
  assert.equal(nodeKindOf({ man_made: 'street_cabinet' }), null);
  assert.equal(
    nodeKindOf({ man_made: 'street_cabinet', street_cabinet: 'telecom' }),
    'cabinet',
  );
});

test('city nodes: parse and card', () => {
  const el = {
    type: 'way',
    id: 7,
    center: { lat: 1, lon: 2 },
    tags: { power: 'substation', voltage: '66000;11000', name: 'North' },
  };
  const list = parseCityNodes({
    elements: [el, el, { type: 'node', id: 1, lat: 1, lon: 1, tags: {} }],
  });
  assert.equal(list.length, 1);
  const card = describeCityNode(list[0]);
  assert.equal(card.title, 'North');
  assert.equal(card.subtitle, 'Substation');
  assert.ok(card.rows.some(([k, v]) => k === 'Voltage' && v === '66 / 11 kV'));
  assert.equal(voltageLabel('unknown'), null);
  assert.match(
    cityNodesQuery({ lamin: 1, lomin: 2, lamax: 3, lomax: 4 }),
    /\(1[^)]*,2[^)]*,3[^)]*,4/,
  );
});

test('the node index counts each node once, syncs sectors and survives a reload', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const nodes = [
    cam('node/1', 34.01, -118.31, {}, 'radio'),
    cam('node/2', 34.02, -118.32, {}, 'siren'),
    cam('node/3', 34.22, -118.32, {}, 'radio'),
  ];
  const here = { lat: 34.05, lon: -118.35 };
  const ix = createNodeIndex(storage);
  assert.equal(ix.add(nodes.slice(0, 1)).length, 1);
  assert.equal(ix.add(nodes.slice(0, 1)).length, 0);
  assert.deepEqual(ix.sector(nodes, here), {
    id: sectorOf(here),
    done: 1,
    total: 2,
    pct: 0.5,
  });
  const again = createNodeIndex(storage);
  assert.equal(again.size, 1);
  assert.deepEqual(again.kinds(), { radio: 1 });
  again.clear();
  assert.equal(createNodeIndex(storage).size, 0);
  store.set('argus.nodeIndex', '{broken');
  assert.equal(createNodeIndex(storage).size, 0);
  assert.equal(createNodeIndex(null).add(nodes).length, 3);
});

test('the tiles of a route, in order, with the ones between far points', () => {
  const t = tilesAlong(
    [
      [-118.35, 34.05],
      [-118.05, 34.05],
    ],
    0.1,
  );
  assert.deepEqual(
    t.map((x) => Math.round(x.bbox.lomin * 10)),
    [-1184, -1183, -1182, -1181],
  );
});

test('levels', () => {
  assert.deepEqual(levelFor(0), { level: 0, title: 'VISITOR', next: 25 });
  assert.equal(levelFor(100).title, 'OPERATOR');
  assert.equal(levelFor(99_999).next, null);
  assert.equal(sectorOf({ lat: -33.85, lon: 151.21 }), '33.9S 151.2E');
});
