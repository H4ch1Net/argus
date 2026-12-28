// Comparing routes fairly. Each router times roads its own way (OSRM calls a
// drive 17 minutes that Valhalla calls 20) and lists what it likes, not
// always what is quickest, so routes are only comparable on one clock. Every
// drivable candidate is surveyed by Valhalla (trace_attributes follows a line
// it is given): the time to drive it, the traffic lights on it and the speed
// limits along it, from one request that takes well under a second. They are
// then ranked by that time plus the wait at the lights. TomTom's routes carry
// live traffic and are ranked among themselves. Pure: the navigator asks.

import { cumulative, encodePolyline, haversineM, pointAlong } from './geo.js';
import { SIGNAL_DELAY_S, SIGNAL_MERGE_M, perSignalDelayS } from './signals.js';

/** Valhalla's trace service takes up to 200 km. */
export const SURVEY_MAX_M = 190_000;
const SURVEY_POINTS = 500;
/** What is read of each stretch (the proxy pins this very list). */
export const SURVEY_ATTRIBUTES = Object.freeze([
  'edge.length',
  'edge.road_class',
  'edge.speed_limit',
  'edge.traffic_signal',
  'node.elapsed_time',
  'node.traffic_signal',
  'node.transition_time',
]);
/** Two lines this close are the same road (a dual carriageway included). */
const SAME_ROAD_M = 45;
const SAME_SHARE = 0.94;

/** Travel time plus the expected signal wait: what routes are ranked by. */
export const routeCost = (r) => (r?.durationS ?? 0) + (r?.signalDelayS ?? 0);

/** How many minutes longer than another route, as the two times read when rounded. */
export const minutesMore = (r, best) =>
  Math.round(routeCost(r) / 60) - Math.round(routeCost(best) / 60);

/** The proxy request that surveys a route's line, or null (too long for it). */
export function surveyRequest(route) {
  const line = route?.geometry;
  if (!line || line.length < 2 || route.distanceM > SURVEY_MAX_M) return null;
  const step = Math.max(1, Math.ceil(line.length / SURVEY_POINTS));
  const pts = line.filter((_, i) => i % step === 0 || i === line.length - 1);
  return {
    feed: 'valhalla',
    path: '/trace_attributes',
    params: {
      json: JSON.stringify({
        encoded_polyline: encodePolyline(pts, 6),
        shape_match: 'map_snap',
        costing: 'auto',
        filters: { action: 'include', attributes: SURVEY_ATTRIBUTES },
      }),
    },
  };
}

/**
 * What a survey says of a route, or null when it did not follow it (broken
 * into pieces, or another length):
 *   seconds        the drive on Valhalla's clock
 *   signalsAlongM  metres from the start of each junction with lights (a wide
 *                  one is mapped as several: merged within 40 m)
 *   signalDelayS   the wait expected at them beyond what the seconds hold
 *                  already (Valhalla slows for junctions, lit or not)
 *   limits         [{ toM, kmh }] the posted limit up to each point, null where
 *                  none is mapped
 *   highway        whether any of it is motorway
 */
export function readSurvey(json, route) {
  const edges = Array.isArray(json?.edges) ? json.edges : [];
  if (!edges.length || json.alternate_paths?.length) return null;
  const signalsAlongM = [];
  const limits = [];
  let m = 0;
  let seconds = 0;
  let signalDelayS = 0;
  let highway = false;
  for (const e of edges) {
    const length = Number(e?.length) * 1000;
    if (!(length >= 0)) return null;
    m += length;
    const t = Number(e.end_node?.elapsed_time);
    if (Number.isFinite(t)) seconds = Math.max(seconds, t);
    if (e.road_class === 'motorway') highway = true;
    const kmh = Number(e.speed_limit);
    const limit = kmh >= 5 && kmh <= 160 ? Math.round(kmh) : null;
    const prev = limits[limits.length - 1];
    if (prev && prev.kmh === limit) prev.toM = Math.round(m);
    else limits.push({ toM: Math.round(m), kmh: limit });
    if (e.traffic_signal !== true && e.end_node?.traffic_signal !== true) continue;
    const held = Math.max(0, Number(e.end_node?.transition_time) || 0);
    const last = signalsAlongM[signalsAlongM.length - 1];
    if (last !== undefined && m - last <= SIGNAL_MERGE_M) continue;
    signalsAlongM.push(Math.round(m));
    signalDelayS += Math.max(0, SIGNAL_DELAY_S.drive - held);
  }
  if (!(seconds > 0)) return null;
  if (Math.abs(m - route.distanceM) > 200 + route.distanceM * 0.04) return null;
  return {
    seconds,
    signalsAlongM,
    signalDelayS: Math.round(signalDelayS),
    limits,
    highway,
  };
}

/** Put a survey on its route. TomTom's own time, with live traffic, stands. */
export function applySurvey(route, survey) {
  if (route.provider !== 'tomtom') retime(route, survey.seconds);
  route.signals = survey.signalsAlongM.length;
  route.signalsAlongM = survey.signalsAlongM;
  route.signalDelayS = perSignalDelayS(route) ? survey.signalDelayS : 0;
  route.limits = survey.limits;
  route.usesHighway = Boolean(route.usesHighway || survey.highway);
  return route;
}

/** The posted limit (km/h) at a distance along a route, or null. */
export function limitAt(route, alongM) {
  const l = route?.limits?.find((x) => alongM <= x.toM);
  return l?.kmh ?? null;
}

/** A route on another clock: its steps keep their shares of the time. */
export function retime(route, seconds) {
  const k = seconds / Math.max(1, route.durationS);
  route.durationS = Math.round(seconds);
  for (const s of route.steps) s.durationS = Math.round(s.durationS * k);
  return route;
}

/** The share of `a`'s length that runs within SAME_ROAD_M of `b`. */
function shareOn(a, b) {
  const cum = cumulative(a.geometry);
  const total = cum[cum.length - 1];
  const n = Math.max(8, Math.min(120, Math.round(total / 250)));
  const p = {};
  let on = 0;
  let hint = 0;
  const line = b.geometry;
  for (let i = 0; i <= n; i += 1) {
    pointAlong(a.geometry, cum, (total * i) / n, p);
    // The nearest stretch, looked for from the last one outwards.
    let hit = false;
    const near = (k) => {
      if (k < 0 || k + 1 >= line.length) return false;
      const [x1, y1] = line[k];
      const [x2, y2] = line[k + 1];
      const kx = Math.cos((p.lat * Math.PI) / 180) * 111_195;
      const ax = (x1 - p.lon) * kx;
      const ay = (y1 - p.lat) * 111_195;
      const dx = (x2 - x1) * kx;
      const dy = (y2 - y1) * 111_195;
      const len = dx * dx + dy * dy;
      const t = len > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      return Math.hypot(ax + dx * t, ay + dy * t) <= SAME_ROAD_M;
    };
    for (let d = 0; d < line.length && !hit; d += 1) {
      const k = near(hint + d) ? hint + d : d && near(hint - d) ? hint - d : -1;
      if (k >= 0) {
        hit = true;
        hint = k;
      }
    }
    if (hit) on += 1;
  }
  return on / (n + 1);
}

/** The same way there, give or take a slip road. */
export function sameRoute(a, b) {
  if (
    Math.abs(a.distanceM - b.distanceM) >
    300 + 0.06 * Math.max(a.distanceM, b.distanceM)
  )
    return false;
  const ends = (r) => [r.geometry[0], r.geometry[r.geometry.length - 1]];
  for (let i = 0; i < 2; i += 1) {
    const [p, q] = [ends(a)[i], ends(b)[i]];
    if (haversineM(p[1], p[0], q[1], q[0]) > 400) return false;
  }
  return shareOn(a, b) >= SAME_SHARE && shareOn(b, a) >= SAME_SHARE;
}

/**
 * Quickest first, by routeCost; with highways to be avoided, any route that
 * still uses one comes after all that do not.
 */
export function rankRoutes(routes, { avoidHighways = false } = {}) {
  const uses = (r) => (avoidHighways && r.usesHighway ? 1 : 0);
  return routes.sort((a, b) => uses(a) - uses(b) || routeCost(a) - routeCost(b));
}

/** The quickest `max` that are really different ways, best first. */
export function pickRoutes(routes, { avoidHighways = false, max = 3 } = {}) {
  const out = [];
  for (const r of rankRoutes(routes.slice(), { avoidHighways })) {
    if (!out.some((o) => sameRoute(o, r))) out.push(r);
    if (out.length >= max) break;
  }
  return out;
}
