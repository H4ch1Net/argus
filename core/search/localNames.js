// Named places round the user, by name: "walmart", "in-n-out", "starbucks on
// washington street", "target in la quinta", "Walmart, 79295 CA-111, La Quinta,
// CA 92253". The places are the ones in the basemap's own vector tiles
// (./roadTiles.js), which the map has mostly loaded already, so this answers
// in well under a second, works while someone types, and does not depend on a
// geocoder being up. A tile's place has no address: its street is the nearest
// named road, so two of the same name can be told apart. Pure apart from the
// injected loader; places, never people.

import { haversineM } from '../nav/geo.js';
import { nameFit } from './rank.js';
import { lineRoutes, looksLikeRoad, roadMatch, roadQuery, routeLabel } from './roads.js';

/** A place this close to a road counts as on it. */
const ON_ROAD_M = 160;
/** How far a place's street may be (a store at the back of its car park). */
const STREET_M = 260;
/** The same name this close is the same place (a store and its entrance). */
export const SAME_PLACE_M = 300;

const COUNTRY = /,?\s*(?:usa|u\.s\.a\.?|united states(?: of america)?)\s*$/i;
const tidy = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '');

/**
 * What a place query asks for: its name, and where, when it says so.
 * "Costco" -> { name }; "Starbucks on Main St" -> { name, road }; "Target in
 * La Quinta", "Home Depot, Indio, CA" -> { name, town }; "Walmart, 79295
 * CA-111, La Quinta, CA" -> { name, address }. The whole query is tried as a
 * name too: "Jack in the Box" is not a Jack in a town called the Box.
 * @returns {{ name: string, road?: string, town?: string, address?: string }}
 */
export function parseAsk(query) {
  const q = tidy(String(query ?? '').replace(COUNTRY, ''));
  const parts = q.split(',').map(tidy).filter(Boolean);
  if (parts.length > 1 && !/^\d/.test(parts[0])) {
    const at = parts.findIndex((p, i) => i > 0 && /^\d+[a-z]?\s+\S*[a-z]/i.test(p));
    if (at > 0)
      return { name: parts.slice(0, at).join(', '), address: parts.slice(at).join(', ') };
    if (looksLikeRoad(parts[1])) return { name: parts[0], road: parts[1] };
    return { name: parts[0], town: parts.slice(1).join(', ') };
  }
  if (/^\d/.test(q)) return { name: q };
  const m = /^(.{2,}?)\s+(on|off|at|by|near|in)\s+(.{3,})$/i.exec(q);
  if (!m) return { name: q };
  const where = tidy(m[3]);
  if (looksLikeRoad(where)) return { name: tidy(m[1]), road: where };
  if (/^in$/i.test(m[2]) && !/^the\b/i.test(where))
    return { name: tidy(m[1]), town: where };
  // "Starbucks on Washington": a street said without its "Street".
  if (/^(?:on|off)$/i.test(m[2])) return { name: tidy(m[1]), road: where };
  return { name: q };
}

/** Metres from a point to a polyline of [lat, lon] (flat, for a few hundred metres). */
export function metresToLine(p, coords) {
  const k = Math.cos((p.lat * Math.PI) / 180) * 111_195;
  let best = Infinity;
  for (let i = 0; i + 1 < coords.length; i += 1) {
    const ax = (coords[i][1] - p.lon) * k;
    const ay = (coords[i][0] - p.lat) * 111_195;
    const dx = (coords[i + 1][1] - coords[i][1]) * k;
    const dy = (coords[i + 1][0] - coords[i][0]) * 111_195;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + dx * t, ay + dy * t));
  }
  return best;
}

const MAJOR = /^(?:motorway|trunk|primary|secondary)$/;

/**
 * The road a place is on, as a sign would say it ("Highway 111", not the
 * memorial name it also has), or ''. A main road counts as half as far as a
 * back street: a store's address is on it.
 */
export function streetOf(p, lines) {
  let best = STREET_M;
  let road = null;
  for (const l of lines) {
    if (!l.names?.length && !l.ref) continue;
    if (/^(?:path|rail|ferry|aerialway)$/.test(l.cls)) continue;
    // Nothing's address is on a motorway.
    const weight = l.cls === 'motorway' ? 2 : MAJOR.test(l.cls) ? 0.5 : 1;
    const d = metresToLine(p, l.coords) * weight;
    if (d < best) {
      best = d;
      road = l;
    }
  }
  if (!road) return '';
  const route = MAJOR.test(road.cls) ? lineRoutes(road)[0] : null;
  if (!route) return road.names[0] ?? road.ref;
  return route.type === 'SR' ? `Highway ${route.num.toUpperCase()}` : routeLabel(route);
}

/**
 * The tiles' places whose name fits, nearest first, one per place.
 * @param {{ name: string, cls: string, sub: string, lat: number, lon: number }[]} pois
 */
export function matchNames(pois, name, near, { limit = 8, minFit = 0.75 } = {}) {
  const hits = [];
  for (const p of pois ?? []) {
    if (!p.name) continue;
    const fit = nameFit(name, p.name);
    if (fit < minFit) continue;
    hits.push({ ...p, fit, distM: haversineM(near.lat, near.lon, p.lat, p.lon) });
  }
  // Nearest first among equals; an exact name before one that only holds it.
  hits.sort((a, b) => b.fit - a.fit || a.distM - b.distM);
  const out = [];
  for (const p of hits) {
    // The store's own pump, pharmacy or second entrance is not another choice.
    const again = out.some(
      (o) =>
        haversineM(o.lat, o.lon, p.lat, p.lon) < SAME_PLACE_M &&
        (nameFit(o.name, p.name) >= 0.95 ||
          nameFit(p.name, o.name) >= 0.95 ||
          (o.fit >= 0.95 && p.fit >= 0.95)),
    );
    if (!again) out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Places named as asked round a point.
 * @param {{ roads: Function & { pois: Function }, ask: ReturnType<typeof parseAsk>,
 *   near: {lat:number, lon:number}, ring?: number, limit?: number,
 *   signal?: AbortSignal }} opts
 *   ring: tiles each way round `near` (about 2 km each)
 * @returns {Promise<{ list: object[], onRoad: boolean }>} Places; onRoad: the
 *   road asked for was found and these are the ones on it
 */
export async function findLocalNames({ roads, ask, near, ring = 3, limit = 8, signal }) {
  if (!roads?.pois || !near) return { list: [], onRoad: false };
  const [pois, lines] = await Promise.all([
    roads.pois(near, ring, signal),
    roads(near, ring, signal),
  ]);
  let found = matchNames(pois, ask.name, near, { limit: ask.road ? 60 : limit });
  let onRoad = false;
  if (ask.road && found.length) {
    const side = roadQuery(ask.road);
    const asked = lines.filter(
      (l) => roadMatch(side, { names: l.names, routes: lineRoutes(l) }) >= 0.7,
    );
    const on = found.filter((p) =>
      asked.some((l) => metresToLine(p, l.coords) <= ON_ROAD_M),
    );
    if (on.length) {
      found = on;
      onRoad = true;
    }
  }
  const list = found.slice(0, limit).map((p) => ({
    id: `tile:${p.sub}:${p.lat.toFixed(5)},${p.lon.toFixed(5)}`,
    name: p.name,
    detail: streetOf(p, lines),
    lat: p.lat,
    lon: p.lon,
    kind: p.sub || p.cls || 'place',
    fit: p.fit,
  }));
  return { list, onRoad };
}
