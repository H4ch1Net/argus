// The navigator: search a destination, plan routes, follow one turn by turn.
// One object every shell drives the same way (desktop and phone through
// core/ui/navPanel.js, the car through shell-car, the terminal's `argus
// route`). Pure apart from the injected proxy client and clock: no Cesium, no
// DOM, no timers that outlive a call.
//
//   const nav = createNavigator({ proxyClient });
//   const places = await nav.search('ferry building', { near });
//   const routes = await nav.plan(here, places[0], { mode: 'drive' });
//   nav.start(routes[0]);
//   nav.update(fix);            // every GPS fix
//   nav.subscribe((state) => ...);
//
// Routers (core/nav/providers.js): driving, TomTom with live traffic when the
// proxy has the key and traffic is on; else OSRM and Valhalla together, their
// routes surveyed on one clock and the quickest different ones kept
// (core/nav/compare.js). Avoiding highways, Valhalla alone, which can leave
// them out altogether. Walking and cycling: OSRM, then Valhalla. Routes are
// ranked by travel time plus the expected wait at traffic signals
// (counted by the same survey, else from OSM through Overpass:
// core/nav/signals.js).
// Off the route for 3 fixes: a new route from where the vehicle is, at most
// every 10 s. With live traffic the way ahead is looked at again every few
// minutes, and a clearly quicker one is offered (state.faster).
//
// NavState = { status: 'idle'|'planning'|'previewing'|'navigating'|
//   'rerouting'|'arrived', destination?, routes?, route?, progress?, error? }
// progress = { distanceRemainingM, durationRemainingS, eta, stepIndex,
//   distanceToStepM, step, then?, offRoute, snapped: {lat, lon},
//   signalsAhead?, alongM }

import { PROVIDERS, providerChain, navMode, valhalla } from './providers.js';
import {
  applySurvey,
  pickRoutes,
  rankRoutes,
  readSurvey,
  routeCost,
  sameRoute,
  surveyRequest,
} from './compare.js';
import { routeErrorMessage } from '../route/osrm.js';
import { createProgress } from './progress.js';
import { cumulative } from './geo.js';
import { annotateSignals, createSignalCache } from './signals.js';
import { searchDestinations, reverseName, TOMTOM_SEARCH_FEED } from './search.js';
import { reversePlace } from '../search/reverse.js';
import { createRoadTileLoader } from '../search/roadTiles.js';

export const REROUTE_GAP_MS = 10_000;
/** With live traffic: how often a quicker way is looked for while driving. */
export const FASTER_EVERY_MS = 4 * 60_000;
/** Worth telling the driver: this much sooner, and this share of what is left. */
const FASTER_MIN_S = 120;
const FASTER_SHARE = 0.08;
/** A survey may take this long before its route goes without. */
const SURVEY_TIMEOUT_MS = 4000;
/** A fix older than this is not used to place the vehicle when navigation starts. */
const FIX_FRESH_MS = 30_000;

/** A short ctOS reason for a failed plan. */
export function planErrorMessage(err) {
  const s = Number(err?.status);
  if (err?.code === 'bad-stops') return String(err.message).toUpperCase();
  if (s === 400 || err?.code === 'no-route') return 'NO ROUTE BETWEEN THESE POINTS';
  if (s === 429) return 'ROUTER BUSY: TRY AGAIN SHORTLY';
  if (s === 403) return 'ROUTE REFUSED BY THE PROXY';
  if (s >= 500) return 'ROUTER UNREACHABLE';
  if (err?.code === 'no-proxy') return 'ROUTING NEEDS THE PROXY';
  return 'NO ROUTE';
}

/** The last vertex at or before a distance along the line. */
function nearestIndex(cum, along) {
  let i = 0;
  while (i + 1 < cum.length && cum[i + 1] <= along) i += 1;
  return i;
}

function toPlace(p) {
  const lat = Number(p?.lat ?? p?.latitude);
  const lon = Number(p?.lon ?? p?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    id: p.id ?? `pin:${lat.toFixed(5)},${lon.toFixed(5)}`,
    name: p.name ?? 'DROPPED PIN',
    detail: p.detail ?? '',
    lat,
    lon,
    kind: p.kind ?? 'pin',
  };
}

export { routeCost };

/**
 * @param {{ proxyClient: { getJson: Function } | null, now?: () => number,
 *   hasFeed?: (id: string) => boolean, signals?: boolean, signalTimeoutMs?: number,
 *   log?: (entry: { level: string, source: string, title: string, body?: string }) => void,
 *   places?: object|null, recents?: object|null, roads?: Function|null }} opts
 *   hasFeed: whether the proxy can serve a feed (its /health); without it,
 *   TomTom is tried once and dropped for the session if it is not configured.
 *   places: the saved places (core/places/saved.js), found by search and
 *   listed by search(SAVED_QUERY); recents: where routes were planned to
 *   (core/places/recents.js), added on every plan; roads: the road line
 *   loader for intersections (default: the vector tiles through the proxy).
 */
export function createNavigator({
  proxyClient,
  now = () => Date.now(),
  hasFeed = null,
  signals = true,
  signalTimeoutMs = 4000,
  log = null,
  places = null,
  recents = null,
  roads = undefined,
} = {}) {
  const roadLoader =
    roads === undefined
      ? proxyClient?.getBytes
        ? createRoadTileLoader(proxyClient)
        : null
      : roads;
  let state = Object.freeze({ status: 'idle' });
  const listeners = new Set();
  let planSeq = 0;
  let navSeq = 0;
  let routeSeq = 0;
  let engine = null;
  let lastOpts = null;
  let lastFix = null;
  let rerouting = false;
  let rerouteAt = -Infinity;
  let picked = false; // the driver chose one of the previewed routes
  // TomTom availability: from the proxy's /health when given, else learnt.
  const learnt = { 'tomtom-routing': null, [TOMTOM_SEARCH_FEED]: null };
  const available = (id) =>
    typeof hasFeed === 'function' ? Boolean(hasFeed(id)) : learnt[id] !== false;
  const learn = (id, err) => {
    if (typeof hasFeed !== 'function' && [401, 403, 502].includes(Number(err?.status)))
      learnt[id] = false;
  };
  // Failures go to the given logger (the app's LOGS, the terminal's --verbose),
  // else to the console; never to a popup.
  const note = (level, title, body) => {
    if (!log) {
      console.warn(`[argus] nav: ${title}${body ? `: ${body}` : ''}`);
      return;
    }
    try {
      log({ level, source: 'nav', title, body });
    } catch {
      // a logger must never break navigation
    }
  };

  const signalCache =
    signals && proxyClient
      ? createSignalCache({
          now,
          fetchJson: (ql) =>
            proxyClient.getJson('overpass', '/interpreter', { params: { data: ql } }),
        })
      : null;

  function set(patch) {
    state = Object.freeze({ ...state, ...patch });
    for (const fn of [...listeners]) {
      try {
        fn(state);
      } catch (err) {
        console.error('[argus] nav listener failed', err);
      }
    }
  }

  /** One router's routes; throws when it fails or has none. */
  async function ask(id, from, dest, o) {
    const p = PROVIDERS[id];
    const req = p.request(from, dest, o); // a bad stop list throws: no router would take it
    let json;
    try {
      json = await proxyClient.getJson(req.feed, req.path, { params: req.params });
    } catch (err) {
      if (id === 'tomtom') learn('tomtom-routing', err);
      note('warn', `${id.toUpperCase()} ROUTING FAILED`, err?.message);
      throw err;
    }
    const routes = p.parse(json, o);
    if (!routes.length) {
      const why = id === 'osrm' ? routeErrorMessage(json) : valhalla.errorMessage(json);
      throw Object.assign(new Error(why), { code: 'no-route' });
    }
    if (id === 'tomtom') learnt['tomtom-routing'] = true;
    for (const r of routes) r.id = `r${(routeSeq += 1)}`;
    return routes;
  }

  /** Survey a route (its time, lights and limits); false when it cannot be. */
  async function survey(route) {
    const req = route.mode === 'drive' ? surveyRequest(route) : null;
    if (!req) return false;
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), SURVEY_TIMEOUT_MS);
    });
    try {
      const json = await Promise.race([
        proxyClient.getJson(req.feed, req.path, { params: req.params }),
        late,
      ]);
      const found = json && readSurvey(json, route);
      if (found) applySurvey(route, found);
      return Boolean(found);
    } catch {
      return false; // the lights are counted from the map instead
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Both keyless routers at once, every candidate surveyed on one clock, the
   * quickest different ones kept. One of them down: the other's routes.
   */
  async function bothRouters(from, dest, o) {
    const settled = (p) =>
      p.then(
        (value) => ({ status: 'fulfilled', value }),
        (reason) => ({ status: 'rejected', reason }),
      );
    const asks = [ask('valhalla', from, dest, o), ask('osrm', from, dest, o)].map(
      settled,
    );
    // Once one has answered, the other is given a few seconds more.
    const timers = [];
    const patient = (p, other) =>
      Promise.race([
        p,
        other.then(
          (first) =>
            new Promise((resolve) => {
              if (first.status === 'rejected') return;
              const slow = { status: 'rejected', reason: new Error('slow') };
              timers.push(setTimeout(() => resolve(slow), SURVEY_TIMEOUT_MS));
            }),
        ),
      ]);
    const [v, r] = await Promise.all([
      patient(asks[0], asks[1]),
      patient(asks[1], asks[0]),
    ]);
    timers.forEach(clearTimeout);
    if (v.status === 'rejected' && r.status === 'rejected')
      throw r.reason?.code === 'no-route' ? r.reason : (v.reason ?? r.reason);
    const own = v.status === 'fulfilled' ? v.value : [];
    // Roads Valhalla has listed already need no second survey.
    const more = (r.status === 'fulfilled' ? r.value : []).filter(
      (x) => !own.some((y) => sameRoute(x, y)),
    );
    const [, timed] = await Promise.all([
      Promise.all(own.map(survey)),
      Promise.all(more.map(survey)),
    ]);
    // OSRM's own clock only when all are on it.
    const extra = own.length ? more.filter((_, i) => timed[i]) : more;
    return pickRoutes([...own, ...extra]);
  }

  /**
   * Routes from the best source there is, the quickest first. `quick`: the
   * driver is off the route now: one router that knows which way they face.
   */
  async function computeRoutes(from, dest, o, { quick = false } = {}) {
    if (!proxyClient)
      throw Object.assign(new Error('routing needs the proxy'), { code: 'no-proxy' });
    let chain = providerChain({ ...o, tomtom: available('tomtom-routing') });
    if (quick && Number.isFinite(o.heading))
      chain = [...chain].sort((a, b) => (a === 'osrm') - (b === 'osrm'));
    let lastErr = null;
    for (const id of chain) {
      const together = id === 'osrm' && o.mode === 'drive' && !o.avoidHighways && !quick;
      try {
        const routes = together
          ? await bothRouters(from, dest, o)
          : await ask(id, from, dest, o);
        return rankRoutes(routes, o);
      } catch (err) {
        if (err?.code === 'bad-stops') throw err;
        lastErr = err;
        if (together) break; // both were asked
      }
    }
    throw lastErr ?? Object.assign(new Error('no route found'), { code: 'no-route' });
  }

  /**
   * Count signals on each route that has none yet (a survey, else OSM through
   * Overpass); resolve within `waitMs` whatever they do (a late count still
   * lands on the route objects, and the state is re-sent when it does).
   */
  function countSignals(routes, onLate, waitMs = signalTimeoutMs) {
    if (!signalCache) return Promise.resolve(false);
    const work = Promise.all(
      routes.map(async (r) => {
        if (Number.isFinite(r.signals) || (await survey(r))) return;
        await annotateSignals(r, signalCache).catch((err) => {
          note('warn', 'SIGNAL COUNT FAILED', err?.message);
        });
      }),
    );
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('late'), waitMs);
    });
    return Promise.race([work.then(() => 'done'), timeout]).then((how) => {
      clearTimeout(timer);
      if (how === 'late') work.then(onLate);
      return how === 'done';
    });
  }

  function options(raw = {}) {
    return {
      mode: navMode(raw.mode ?? 'drive') ?? 'drive',
      avoidHighways: Boolean(raw.avoidHighways),
      traffic: raw.traffic !== false,
      heading: Number.isFinite(raw.heading) ? raw.heading : null,
    };
  }

  /** Follow a new route to the same destination, from where the vehicle is. */
  function take(best) {
    engine = createProgress(best, { now });
    fasterAt = now();
    const r = lastFix ? engine.update(lastFix) : { progress: engine.initial() };
    set({
      status: 'navigating',
      route: best,
      routes: [best],
      progress: r.progress,
      faster: undefined,
    });
    const mine = engine;
    countSignals([best], () => engine === mine && set({}), 0).then(
      (done) => done && engine === mine && set({}),
    );
  }

  // With live traffic, look at the way ahead again now and then. The answer is
  // offered, never taken: the driver decides (takeFaster).
  let fasterAt = -Infinity;
  let looking = false;
  async function lookForFaster(fix) {
    if (looking || rerouting || lastOpts?.mode !== 'drive' || !lastOpts.traffic) return;
    if (state.route?.provider !== 'tomtom' || !available('tomtom-routing')) return;
    if (now() - fasterAt < FASTER_EVERY_MS) return;
    if (!(state.progress?.durationRemainingS > 5 * 60) || state.progress.offRoute) return;
    fasterAt = now();
    looking = true;
    const seq = navSeq;
    const route = state.route;
    try {
      const moving = Number(fix.speed) > 2 && Number.isFinite(fix.heading);
      const found = rankRoutes(
        await ask('tomtom', { lat: fix.lat, lon: fix.lon }, state.destination, {
          ...lastOpts,
          heading: moving ? fix.heading : null,
        }),
        lastOpts,
      );
      if (seq !== navSeq || state.route !== route || state.status !== 'navigating')
        return;
      const line = state.route.geometry;
      const cum = cumulative(line);
      const from = nearestIndex(cum, state.progress.alongM ?? 0);
      const ahead = {
        geometry: line.slice(from),
        distanceM: state.progress.distanceRemainingM,
      };
      // The same roads under today's traffic, when they are among the answers.
      const same =
        ahead.geometry.length > 1 ? found.find((r) => sameRoute(r, ahead)) : null;
      const left = same ? routeCost(same) : state.progress.durationRemainingS;
      const best = found[0];
      const savesS = Math.round(left - routeCost(best));
      if (best !== same && savesS >= Math.max(FASTER_MIN_S, left * FASTER_SHARE))
        set({ faster: { route: best, savesS } });
      else if (state.faster) set({ faster: undefined });
    } catch {
      // the route being driven stands
    } finally {
      looking = false;
    }
  }

  function reroute(fix) {
    if (rerouting || now() - rerouteAt < REROUTE_GAP_MS || !state.destination) return;
    rerouting = true;
    rerouteAt = now();
    const seq = navSeq;
    const moving = Number(fix.speed) > 2 && Number.isFinite(fix.heading);
    set({ status: 'rerouting' });
    computeRoutes(
      { lat: fix.lat, lon: fix.lon },
      state.destination,
      { ...lastOpts, heading: moving ? fix.heading : null },
      { quick: true },
    )
      .then(async (routes) => {
        if (seq !== navSeq) return;
        // The new route at once: the driver is at the junction now. Its
        // traffic lights are counted behind it.
        take(routes[0]);
      })
      .catch((err) => {
        note('warn', 'REROUTE FAILED', err?.message);
        if (seq === navSeq && state.status === 'rerouting') set({ status: 'navigating' });
      })
      .finally(() => {
        rerouting = false;
      });
  }

  // Where routes were planned to, for WHERE TO's RECENT list (a moving
  // target is not a place to go back to).
  function remember(place) {
    const p = toPlace(place);
    if (!p || !recents || p.kind === 'target') return;
    try {
      recents.add({
        ...p,
        id: String(p.id).replace(/^(saved|recent):/, ''),
        name:
          p.name === 'DROPPED PIN' ? `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : p.name,
      });
    } catch {
      // storage is a convenience: never fail a plan for it
    }
  }

  return {
    /**
     * Places for a query, biased near `near` (the user, else the view centre).
     * @returns {Promise<Array<{ id, name, detail, lat, lon, kind }>>}
     */
    async search(query, { near = null, limit = 8, signal, typing = false } = {}) {
      const client = proxyClient && {
        getJson: (feed, path, opts) =>
          proxyClient.getJson(feed, path, opts).then(
            (j) => {
              if (feed === TOMTOM_SEARCH_FEED) learnt[TOMTOM_SEARCH_FEED] = true;
              return j;
            },
            (err) => {
              if (feed === TOMTOM_SEARCH_FEED) learn(TOMTOM_SEARCH_FEED, err);
              throw err;
            },
          ),
      };
      return searchDestinations(client, query, {
        near,
        limit,
        tomtom: available(TOMTOM_SEARCH_FEED),
        signal,
        places,
        recents,
        roads: roadLoader,
        typing,
      });
    },

    /**
     * Routes from `from` to `to`, best first (travel time plus signal wait).
     * Sets the state to planning, then previewing (or idle with `error`).
     */
    async plan(from, to, raw = {}) {
      const o = options(raw);
      const dest = toPlace(to);
      const seq = (planSeq += 1);
      navSeq += 1;
      engine = null;
      set({
        status: 'planning',
        destination: dest ?? undefined,
        routes: undefined,
        route: undefined,
        progress: undefined,
        error: undefined,
      });
      try {
        if (!dest)
          throw Object.assign(new Error('no destination'), { code: 'bad-stops' });
        const start = toPlace(from);
        if (!start)
          throw Object.assign(new Error('no start position'), { code: 'bad-stops' });
        const routes = await computeRoutes(start, dest, o);
        if (seq !== planSeq) return routes;
        // Counted late, the lights may change which is quickest: ranked again,
        // and the new best shown unless one was picked by hand.
        picked = false;
        await countSignals(
          routes,
          () => {
            if (seq !== planSeq || state.status !== 'previewing') return;
            rankRoutes(routes, o);
            set({ routes: routes.slice(), ...(picked ? {} : { route: routes[0] }) });
          },
          Number.isFinite(raw.signalWaitMs) ? raw.signalWaitMs : signalTimeoutMs,
        );
        if (seq !== planSeq) return routes;
        rankRoutes(routes, o);
        lastOpts = o;
        set({ status: 'previewing', routes, route: routes[0] });
        remember(dest);
        return routes;
      } catch (err) {
        if (seq === planSeq) set({ status: 'idle', error: planErrorMessage(err) });
        throw err;
      }
    },

    /**
     * Plan again to the same destination while driving (avoid highways, or
     * allow them again) and follow the best route. The route being driven
     * stays until the new one is there, and if none is found.
     */
    async replan(raw = {}) {
      const dest = state.destination;
      if (!lastFix || !dest || !['navigating', 'rerouting'].includes(state.status))
        throw Object.assign(new Error('no route to change'), { code: 'no-route' });
      const o = options({ ...lastOpts, ...raw });
      const seq = navSeq;
      const moving = Number(lastFix.speed) > 2 && Number.isFinite(lastFix.heading);
      const routes = await computeRoutes({ lat: lastFix.lat, lon: lastFix.lon }, dest, {
        ...o,
        heading: moving ? lastFix.heading : null,
      });
      if (seq !== navSeq) return null; // ended, or another trip, meanwhile
      lastOpts = o;
      take(routes[0]);
      return routes[0];
    },

    /** Start turn-by-turn on a route (one of state.routes, or the previewed one). */
    start(route) {
      const r = route ?? state.route ?? state.routes?.[0];
      if (!r) throw new Error('no route to start');
      navSeq += 1;
      planSeq += 1;
      lastOpts ??= options({ mode: r.mode, avoidHighways: r.avoidHighways });
      engine = createProgress(r, { now });
      fasterAt = now();
      const fresh =
        lastFix && (!Number.isFinite(lastFix.t) || now() - lastFix.t < FIX_FRESH_MS);
      const progress = fresh ? engine.update(lastFix).progress : engine.initial();
      set({
        status: 'navigating',
        route: r,
        routes: state.routes ?? [r],
        progress,
        error: undefined,
      });
    },

    /** End navigation or the preview: back to idle. */
    stop() {
      navSeq += 1;
      planSeq += 1;
      engine = null;
      rerouting = false;
      set({
        status: 'idle',
        destination: undefined,
        routes: undefined,
        route: undefined,
        progress: undefined,
        error: undefined,
        faster: undefined,
      });
    },

    /** One GPS fix: { lat, lon, heading?, speed?, accuracy?, t }. */
    update(fix) {
      const lat = Number(fix?.lat);
      const lon = Number(fix?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      lastFix = { ...fix, lat, lon };
      if (!engine || (state.status !== 'navigating' && state.status !== 'rerouting'))
        return;
      const r = engine.update(lastFix);
      if (r.arrived) {
        set({
          status: 'arrived',
          progress: {
            ...r.progress,
            distanceRemainingM: 0,
            durationRemainingS: 0,
            eta: now(),
          },
        });
        engine = null;
        return;
      }
      set({ progress: r.progress });
      if (r.offRoute) reroute(lastFix);
      else lookForFaster(lastFix);
    },

    /** Follow the quicker way that was offered (state.faster). */
    takeFaster() {
      const f = state.faster;
      if (!f || state.status !== 'navigating') return null;
      take(f.route);
      return f.route;
    },
    /** Not now: no other offer for a while (three looks' time). */
    dismissFaster() {
      if (!state.faster) return;
      fasterAt = now() + 2 * FASTER_EVERY_MS;
      set({ faster: undefined });
    },

    get state() {
      return state;
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    // --- beyond the contract: what the panels use ---------------------------
    /** Highlight one of the previewed routes (a route or its id). */
    select(which) {
      if (state.status !== 'previewing') return;
      const r = state.routes?.find((x) => x === which || x.id === which);
      if (r) picked = true;
      if (r && r !== state.route) set({ route: r });
    },
    /** Whether live traffic (TomTom) can be asked for. */
    get traffic() {
      return Boolean(proxyClient) && available('tomtom-routing');
    },
    /** A name for a dropped pin (Nominatim reverse), or null. */
    reverse: (lat, lon, opts) => reverseName(proxyClient, lat, lon, opts),
    /** What is at a point (Photon reverse): { name, detail, city, state } or null. */
    reversePlace: (lat, lon, opts) => reversePlace(proxyClient, lat, lon, opts),
    /** The saved places and recent destinations this navigator searches. */
    places,
    recents,
    /** Keep a destination's newer name in the recent list (a dropped pin named later). */
    remember: (place) => remember(place),
    /** The last fix given to update(). */
    get lastFix() {
      return lastFix;
    },
  };
}
