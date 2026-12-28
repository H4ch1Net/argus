// The navigation contract end to end, over a fake proxy client that answers
// with the real router fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createNavigator,
  planErrorMessage,
  routeCost,
  FASTER_EVERY_MS,
} from './navigator.js';
import { createDriveSim } from './simulate.js';
import { destination } from './geo.js';

const fixture = (name) =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const FROM = { lat: 37.7749, lon: -122.4194 };
const TO = {
  id: 'osm:x',
  name: 'Folsom St',
  detail: 'SF',
  lat: 37.7599,
  lon: -122.4148,
  kind: 'place',
};

function fakeProxy(answers = {}) {
  const calls = [];
  return {
    calls,
    getJson: async (feed, path, opts = {}) => {
      calls.push({ feed, path, params: opts.params });
      const a = answers[feed];
      if (a === undefined) throw Object.assign(new Error(`no ${feed}`), { status: 502 });
      if (a instanceof Error) throw a;
      return typeof a === 'function' ? a(path, opts.params) : a;
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test('plan: OSRM first, routes ranked with the signal wait, previewing', async () => {
  const proxy = fakeProxy({
    osrm: fixture('osrm-sf-car.json'),
    overpass: fixture('overpass-sf-signals.json'),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false });
  const seen = [];
  nav.subscribe((s) => seen.push(s.status));
  const routes = await nav.plan(FROM, TO, { mode: 'drive' });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].provider, 'osrm');
  assert.match(routes[0].id, /^r\d+$/);
  assert.equal(routes[0].signals, 9);
  assert.equal(routeCost(routes[0]), routes[0].durationS + routes[0].signalDelayS);
  assert.deepEqual(seen, ['planning', 'previewing']);
  assert.equal(nav.state.status, 'previewing');
  assert.equal(nav.state.route, routes[0]);
  assert.deepEqual(nav.state.destination, TO);
  assert.equal(Object.isFrozen(nav.state), true);
  assert.deepEqual(
    proxy.calls.map((c) => c.feed),
    // Both routers, the survey (down here, twice asked), then the lights.
    ['valhalla', 'osrm', 'valhalla', 'valhalla', 'overpass'],
  );
});

test('avoid highways goes to Valhalla; a failing router falls back to the next', async () => {
  const proxy = fakeProxy({
    valhalla: (path, params) => {
      assert.deepEqual(JSON.parse(params.json).costing_options, {
        auto: { exclude_highways: true },
      });
      return fixture('valhalla-sf-avoid.json');
    },
    overpass: fixture('overpass-sf-signals.json'),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false });
  const routes = await nav.plan(FROM, TO, { avoidHighways: true });
  assert.equal(routes.length, 3);
  assert.ok(routes.every((r) => r.provider === 'valhalla' && r.avoidHighways));
  for (let i = 1; i < routes.length; i += 1)
    assert.ok(routeCost(routes[i]) >= routeCost(routes[i - 1]), 'best first');

  // OSRM down: Valhalla answers instead.
  const p2 = fakeProxy({ valhalla: fixture('valhalla-sf-avoid.json') });
  const n2 = createNavigator({ proxyClient: p2, hasFeed: () => false, signals: false });
  const r2 = await n2.plan(FROM, TO, { mode: 'walk' });
  assert.equal(r2[0].provider, 'valhalla');
  assert.deepEqual(
    p2.calls.map((c) => c.feed),
    ['osrm', 'valhalla'],
  );
});

test('TomTom with traffic when the proxy has the key; learnt when it has not', async () => {
  const proxy = fakeProxy({
    'tomtom-routing': fixture('tomtom-route-documented.json'),
    overpass: fixture('overpass-sf-signals.json'),
  });
  const nav = createNavigator({
    proxyClient: proxy,
    hasFeed: (id) => id === 'tomtom-routing',
  });
  assert.equal(nav.traffic, true);
  const routes = await nav.plan(FROM, TO, { traffic: true });
  assert.equal(routes[0].provider, 'tomtom');
  assert.equal(routes[0].trafficDelayS, 64);
  assert.equal(routes[0].signalDelayS, 0);

  // No hasFeed: TomTom is tried once, then dropped for the session.
  const p2 = fakeProxy({ osrm: fixture('osrm-sf-car.json') });
  const n2 = createNavigator({ proxyClient: p2, signals: false });
  await n2.plan(FROM, TO);
  await n2.plan(FROM, TO);
  assert.deepEqual(
    p2.calls.map((c) => c.feed),
    [
      'tomtom-routing',
      ...['valhalla', 'osrm', 'valhalla'],
      ...['valhalla', 'osrm', 'valhalla'],
    ],
  );
  assert.equal(n2.traffic, false);
});

test('a failed plan goes back to idle with a ctOS reason', async () => {
  const nav = createNavigator({
    proxyClient: fakeProxy({
      osrm: Object.assign(new Error('400'), { status: 400 }),
      valhalla: Object.assign(new Error('400'), { status: 400 }),
    }),
    hasFeed: () => false,
  });
  await assert.rejects(nav.plan(FROM, TO));
  assert.equal(nav.state.status, 'idle');
  assert.equal(nav.state.error, 'NO ROUTE BETWEEN THESE POINTS');
  await assert.rejects(nav.plan(FROM, { lat: 48.86, lon: 2.35 }), /too long/);
  assert.match(nav.state.error, /TOO LONG/);
  const off = createNavigator({ proxyClient: null });
  await assert.rejects(off.plan(FROM, TO));
  assert.equal(off.state.error, 'ROUTING NEEDS THE PROXY');
  assert.equal(planErrorMessage({ status: 429 }), 'ROUTER BUSY: TRY AGAIN SHORTLY');
});

test('navigate: progress per fix, reroute when off route, then arrival', async () => {
  let t = 5_000_000;
  const osrmAnswers = [fixture('osrm-sf-car.json'), fixture('osrm-sf-car.json')];
  const proxy = fakeProxy({
    osrm: () => osrmAnswers.shift() ?? fixture('osrm-sf-car.json'),
    overpass: fixture('overpass-sf-signals.json'),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false, now: () => t });
  const [route] = await nav.plan(FROM, TO);
  nav.start(route);
  assert.equal(nav.state.status, 'navigating');
  assert.equal(nav.state.progress.stepIndex, 1);
  const sim = createDriveSim(route);
  nav.update({ ...sim.fixAt(20, t), t });
  const p = nav.state.progress;
  assert.ok(p.distanceRemainingM < route.distanceM);
  assert.equal(p.eta, t + p.durationRemainingS * 1000);
  assert.equal(typeof p.step.instruction, 'string');

  // Three fixes 80 m off the line: a reroute from there.
  const on = sim.fixAt(20, t);
  const side = destination(on.lat, on.lon, (on.heading + 90) % 360, 80);
  const osrmCalls = () => proxy.calls.filter((c) => c.feed === 'osrm').length;
  const before = osrmCalls();
  for (let i = 0; i < 3; i += 1) {
    t += 1000;
    nav.update({ ...side, heading: on.heading, speed: 10, accuracy: 5, t });
  }
  assert.equal(nav.state.status, 'rerouting');
  assert.equal(nav.state.progress.offRoute, true);
  await flush();
  await flush();
  await flush();
  assert.equal(osrmCalls(), before + 1);
  const reroute = proxy.calls.filter((c) => c.feed === 'osrm').at(-1);
  assert.ok(
    reroute.path.includes(
      `${Number(side.lon.toFixed(6))},${Number(side.lat.toFixed(6))};`,
    ),
  );
  assert.equal(nav.state.status, 'navigating');
  assert.notEqual(nav.state.route.id, route.id);
  // No second reroute inside 10 s.
  for (let i = 0; i < 3; i += 1) nav.update({ ...side, accuracy: 5, t: (t += 1000) });
  assert.equal(osrmCalls(), before + 1);

  // Drive to the end of the new route.
  const r2 = nav.state.route;
  const s2 = createDriveSim(r2);
  for (let s = 0; s <= s2.durationS + 3 && nav.state.status !== 'arrived'; s += 1) {
    t += 1000;
    nav.update({ ...s2.fixAt(s, t), t });
  }
  assert.equal(nav.state.status, 'arrived');
  assert.equal(nav.state.progress.distanceRemainingM, 0);
  nav.update({ ...s2.fixAt(0, t), t });
  assert.equal(nav.state.status, 'arrived', 'arrival sticks until stop()');
  nav.stop();
  assert.equal(nav.state.status, 'idle');
  assert.equal(nav.state.route, undefined);
});

test('search: places through the navigator, TomTom when keyed', async () => {
  const proxy = fakeProxy({
    photon: fixture('photon-ferry-building.json'),
    'tomtom-search': fixture('tomtom-search-documented.json'),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => true });
  const places = await nav.search('ferry building', {
    near: { lat: 37.78, lon: -122.41 },
  });
  // Both providers answer; the exact name ranks first (core/search/rank.js).
  assert.equal(places[0].name, 'Ferry Building');
  assert.ok(places.some((p) => p.name === 'Ferry Building Marketplace'));
  assert.ok(places.length <= 8);
  const nav2 = createNavigator({ proxyClient: proxy, hasFeed: () => false });
  await nav2.search('ferry building');
  assert.equal(proxy.calls.filter((c) => c.feed === 'tomtom-search').length, 1);
});

test('a late signal count still lands, and re-sends the state', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const proxy = fakeProxy({
    osrm: fixture('osrm-sf-car.json'),
    overpass: () => gate.then(() => fixture('overpass-sf-signals.json')),
  });
  const nav = createNavigator({
    proxyClient: proxy,
    hasFeed: () => false,
    signalTimeoutMs: 5,
  });
  const [r] = await nav.plan(FROM, TO);
  assert.equal(r.signals, undefined);
  let sent = 0;
  nav.subscribe(() => (sent += 1));
  release();
  await flush();
  await flush();
  await flush();
  assert.equal(r.signals, 9);
  assert.equal(sent, 1);
});

test('a planned destination becomes a recent one; saved places are searched', async () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };
  const { createRecents } = await import('../places/recents.js');
  const { createPlacesStore } = await import('../places/saved.js');
  const recents = createRecents(storage);
  const places = createPlacesStore(storage);
  places.add({ name: 'Ferry dock', lat: 37.795, lon: -122.393, kind: 'work' });
  const proxy = fakeProxy({ osrm: fixture('osrm-sf-car.json') });
  const nav = createNavigator({
    proxyClient: proxy,
    hasFeed: () => false,
    signals: false,
    places,
    recents,
    roads: null,
  });
  await nav.plan(FROM, TO, { mode: 'drive' });
  assert.deepEqual(
    recents.list().map((p) => p.name),
    ['Folsom St'],
  );
  // A dropped pin is kept by its coordinates until it has a name.
  await nav.plan(FROM, { lat: 37.77, lon: -122.41 }, { mode: 'drive' });
  assert.equal(recents.list()[0].name, '37.77000, -122.41000');
  nav.remember({ lat: 37.77, lon: -122.41, name: '1500 Folsom Street' });
  assert.equal(recents.list()[0].name, '1500 Folsom Street');
  assert.equal(recents.list().length, 2);
  // A moving target is not a place to go back to.
  await nav.plan(FROM, { lat: 37.7, lon: -122.45, name: 'N123', kind: 'target' });
  assert.equal(recents.list().length, 2);
  // HOME / WORK / SAVED through the navigator (the car asks this before typing).
  const list = await nav.search('@saved', { near: FROM });
  assert.deepEqual(
    list.map((p) => p.kind),
    ['work', 'recent', 'recent'],
  );
  assert.equal(nav.places, places);
  assert.equal(nav.recents, recents);
});

test('a reroute never waits for the traffic light count', async () => {
  let t = 5_000_000;
  let stuck = false;
  const proxy = fakeProxy({
    osrm: () => fixture('osrm-sf-car.json'),
    overpass: () => (stuck ? new Promise(() => {}) : fixture('overpass-sf-signals.json')),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false, now: () => t });
  const [route] = await nav.plan(FROM, TO);
  nav.start(route);
  stuck = true;
  const on = createDriveSim(route).fixAt(20, t);
  const side = destination(on.lat, on.lon, (on.heading + 90) % 360, 80);
  for (let i = 0; i < 3; i += 1)
    nav.update({ ...side, speed: 10, accuracy: 5, t: (t += 1000) });
  await flush();
  await flush();
  assert.equal(nav.state.status, 'navigating');
  assert.notEqual(nav.state.route.id, route.id);
});

test('replan: a new route to the same place; the driven one stays if none is found', async () => {
  let t = 5_000_000;
  let refuse = false;
  const proxy = fakeProxy({
    osrm: () => {
      if (refuse) throw Object.assign(new Error('no route'), { status: 400 });
      return fixture('osrm-sf-car.json');
    },
    overpass: fixture('overpass-sf-signals.json'),
  });
  const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false, now: () => t });
  await assert.rejects(nav.replan({ avoidHighways: true }), /no route to change/);
  const [route] = await nav.plan(FROM, TO);
  nav.start(route);
  const sim = createDriveSim(route);
  nav.update({ ...sim.fixAt(20, t), t });

  refuse = true;
  await assert.rejects(nav.replan({ avoidHighways: true }));
  assert.equal(nav.state.status, 'navigating');
  assert.equal(nav.state.route.id, route.id);
  nav.update({ ...sim.fixAt(25, (t += 5000)), t });
  assert.ok(nav.state.progress.alongM > 0, 'still followed');

  refuse = false;
  const next = await nav.replan({ avoidHighways: false });
  assert.notEqual(next.id, route.id);
  assert.equal(nav.state.route, next);
  assert.equal(nav.state.status, 'navigating');
  assert.deepEqual(nav.state.destination, TO);
});

// ------------------------------------------------- the quickest, really

const straight = (dLat, n = 40) =>
  Array.from({ length: n + 1 }, (_, i) => [
    -122.4194 + (0.0046 * i) / n,
    37.7749 - (0.015 * i) / n + dLat * Math.sin((Math.PI * i) / n),
  ]);
const osrmRoute = (geometry, duration) => ({
  geometry: { coordinates: geometry },
  distance: 1700,
  duration,
  legs: [
    {
      summary: '',
      steps: [
        {
          name: 'A',
          distance: 1700,
          duration,
          maneuver: { type: 'depart', location: geometry[0] },
        },
        {
          name: 'A',
          distance: 0,
          duration: 0,
          maneuver: { type: 'arrive', location: geometry.at(-1) },
        },
      ],
    },
  ],
});

test('OSRM and Valhalla on one clock: the quickest leads, whoever found it', async () => {
  const traced = [];
  const proxy = fakeProxy({
    // OSRM likes its first route better; it is the slower one on the road.
    osrm: {
      code: 'Ok',
      routes: [osrmRoute(straight(0.004), 200), osrmRoute(straight(-0.004), 210)],
    },
    valhalla: (path, params) => {
      if (path === '/route')
        return Promise.reject(Object.assign(new Error('442'), { status: 400 }));
      const b = JSON.parse(params.json);
      traced.push(b.shape_match);
      const time = traced.length === 1 ? 400 : 260;
      return { edges: [{ length: 1.7, end_node: { elapsed_time: time } }] };
    },
  });
  const nav = createNavigator({
    proxyClient: proxy,
    hasFeed: () => false,
    signals: false,
  });
  const routes = await nav.plan(FROM, TO);
  assert.deepEqual(traced, ['map_snap', 'map_snap']);
  assert.deepEqual(
    routes.map((r) => r.durationS),
    [260, 400],
  );
  // The steps are on the same clock, or the arrival time would drift.
  assert.equal(routes[0].steps[0].durationS, 260);
});

test('lights counted late re-rank the routes, unless one was picked by hand', async () => {
  for (const pick of [false, true]) {
    let release;
    const gate = new Promise((r) => (release = r));
    const a = straight(0.004);
    // Ten lights on the quicker route: 120 s of waiting.
    const lights = a
      .filter((_, i) => i % 4 === 2)
      .map(([lon, lat], i) => ({ type: 'node', id: i, lat, lon }));
    const proxy = fakeProxy({
      osrm: { code: 'Ok', routes: [osrmRoute(a, 200), osrmRoute(straight(-0.004), 230)] },
      overpass: () => gate.then(() => ({ elements: lights })),
    });
    const nav = createNavigator({ proxyClient: proxy, hasFeed: () => false });
    const [first, second] = await nav.plan(FROM, TO, { signalWaitMs: 5 });
    assert.equal(nav.state.route, first);
    if (pick) nav.select(first.id);
    release();
    for (let i = 0; i < 6; i += 1) await flush();
    assert.equal(nav.state.routes[0], second);
    assert.equal(nav.state.route, pick ? first : second);
  }
});

test('live traffic: a clearly quicker way ahead is offered, and taken when asked', async () => {
  let t = 5_000_000;
  const tt = fixture('tomtom-route-documented.json');
  const long = structuredClone(tt);
  for (const r of long.routes) {
    const k = 1800 / r.summary.travelTimeInSeconds;
    r.summary.travelTimeInSeconds = 1800;
    for (const i of r.guidance.instructions) i.travelTimeInSeconds *= k;
  }
  let answer = long;
  const proxy = fakeProxy({ 'tomtom-routing': () => answer });
  const nav = createNavigator({
    proxyClient: proxy,
    hasFeed: (id) => id === 'tomtom-routing',
    signals: false,
    now: () => t,
  });
  const [route] = await nav.plan(FROM, TO);
  nav.start(route);
  const at = createDriveSim(route).fixAt(5, t);
  nav.update({ ...at, t });
  assert.equal(proxy.calls.length, 1, 'not asked again at once');
  // Another way, ten minutes quicker.
  answer = structuredClone(long);
  answer.routes = [answer.routes[0]];
  answer.routes[0].summary.travelTimeInSeconds = 600;
  for (const leg of answer.routes[0].legs)
    leg.points = leg.points.map((p, i, all) => ({
      latitude: p.latitude,
      longitude: p.longitude + 0.02 * Math.sin((Math.PI * i) / (all.length - 1)),
    }));
  t += FASTER_EVERY_MS;
  nav.update({ ...at, t });
  for (let i = 0; i < 4; i += 1) await flush();
  assert.ok(nav.state.faster?.savesS > 600, String(nav.state.faster?.savesS));
  assert.equal(nav.state.route, route, 'offered, not taken');
  // KEEP: quiet for three looks' time, then it may be offered again.
  nav.dismissFaster();
  const look = async (after) => {
    t += after;
    nav.update({ ...at, t });
    for (let i = 0; i < 4; i += 1) await flush();
    return Boolean(nav.state.faster);
  };
  assert.equal(await look(FASTER_EVERY_MS), false);
  assert.equal(await look(2 * FASTER_EVERY_MS), true);
  const taken = nav.takeFaster();
  assert.equal(nav.state.route, taken);
  assert.equal(nav.state.faster, undefined);
});
