import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePolyline, encodePolyline } from './geo.js';
import {
  pickRoutes,
  rankRoutes,
  sameRoute,
  applySurvey,
  limitAt,
  readSurvey,
  surveyRequest,
} from './compare.js';

const line = (off, n = 60) =>
  Array.from({ length: n + 1 }, (_, i) => [
    -116.2 - (0.1 * i) / n,
    33.7 + off * Math.sin((Math.PI * i) / n),
  ]);
const route = (geometry, durationS, extra = {}) => ({
  geometry,
  distanceM: 9300,
  durationS,
  steps: [],
  ...extra,
});

test('polylines survive the round trip', () => {
  const l = line(0.01);
  const back = decodePolyline(encodePolyline(l));
  assert.equal(back.length, l.length);
  for (let i = 0; i < l.length; i += 1) assert.ok(Math.abs(back[i][1] - l[i][1]) < 1e-6);
});

test('a line to time: thinned, and only as long as the service takes', () => {
  const r = route(line(0, 5000), 600);
  const body = JSON.parse(surveyRequest(r).params.json);
  assert.ok(decodePolyline(body.encoded_polyline).length <= 502);
  assert.equal(surveyRequest({ ...r, distanceM: 250_000 }), null);
});

const edge = (km, elapsed, extra = {}, node = {}) => ({
  length: km,
  road_class: 'primary',
  ...extra,
  end_node: { elapsed_time: elapsed, ...node },
});

test('a survey: the time, the lights once each, the limits, and only of this route', () => {
  const r = route(line(0), 500, { provider: 'osrm', mode: 'drive' });
  r.steps = [{ durationS: 400 }, { durationS: 100 }];
  const json = {
    edges: [
      edge(3, 200, { speed_limit: 56, traffic_signal: true }),
      // The far side of the same junction.
      edge(0.02, 205, { speed_limit: 56 }, { traffic_signal: true }),
      edge(6.28, 700, { speed_limit: 80 }, { traffic_signal: true, transition_time: 5 }),
    ],
  };
  const s = readSurvey(json, r);
  assert.equal(s.seconds, 700);
  assert.deepEqual(s.signalsAlongM, [3000, 9300]);
  // Twelve seconds each, less the five the time holds already.
  assert.equal(s.signalDelayS, 12 + 7);
  assert.deepEqual(s.limits, [
    { toM: 3020, kmh: 56 },
    { toM: 9300, kmh: 80 },
  ]);
  assert.equal(s.highway, false);
  applySurvey(r, s);
  assert.equal(r.durationS, 700);
  assert.deepEqual(
    r.steps.map((x) => x.durationS),
    [560, 140],
  );
  assert.equal(limitAt(r, 100), 56);
  assert.equal(limitAt(r, 5000), 80);
  assert.equal(limitAt({}, 5000), null);
  // Broken off half way, or nothing at all.
  assert.equal(readSurvey({ edges: json.edges.slice(0, 2) }, r), null);
  assert.equal(readSurvey({}, r), null);
  // Live traffic is not overruled; its times hold the lights already.
  const tt = route(line(0), 900, {
    provider: 'tomtom',
    mode: 'drive',
    trafficDelayS: 60,
  });
  applySurvey(tt, s);
  assert.equal(tt.durationS, 900);
  assert.equal(tt.signalDelayS, 0);
  assert.equal(tt.signals, 2);
});

test('the same road is one choice; another way there is another', () => {
  const a = route(line(0), 600);
  assert.equal(sameRoute(a, route(line(0.0002), 640)), true); // the other carriageway
  assert.equal(sameRoute(a, route(line(0.01), 640)), false);
  assert.deepEqual(
    pickRoutes([a, route(line(0.0002), 580), route(line(0.01), 590)]).map(
      (r) => r.durationS,
    ),
    [580, 590],
  );
});

test('quickest first with the lights; a highway comes last when it is to be avoided', () => {
  const slowLights = route(line(0), 500, { signalDelayS: 200 });
  const plain = route(line(0.01), 600);
  const hwy = route(line(0.02), 300, { usesHighway: true });
  assert.deepEqual(rankRoutes([slowLights, plain, hwy]), [hwy, plain, slowLights]);
  assert.deepEqual(rankRoutes([hwy, slowLights, plain], { avoidHighways: true }), [
    plain,
    slowLights,
    hwy,
  ]);
});
