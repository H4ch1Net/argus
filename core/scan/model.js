// The scanner's arithmetic, pure: what lies inside the pulse, how exposed a
// spot is to mapped cameras, which cameras a route passes, and which camera is
// next in a direction. The UI is core/ui/scanner.js and core/ui/camHop.js.
//
// GUARDRAIL: everything here reads positions and mapped attributes of public
// infrastructure that Argus already holds. "Exposure" is geometry on the
// facings mapped in OpenStreetMap: no camera is contacted, and nothing reads
// what one sees. Never extend this to people.

import { cameraCones } from '../layers/surveillance/cones.js';
import { haversineM } from '../geo/geofence.js';
import { signalsAlong } from '../nav/signals.js';

const RAD = Math.PI / 180;
export const SCAN_MIN_M = 800;
/** The widest scan that also loads the city's mapped infrastructure. */
export const SCAN_CITY_MAX_M = 2000;
/** Views wider than this (km) scan only the contacts already on the map. */
export const SCAN_CITY_VIEW_KM = 25;
export const SCAN_MAX_M = 2_000_000;
/** A camera this close to a route's line (metres) counts as on it. */
export const ROUTE_CAMERA_M = 35;

/** Initial bearing from a to b, degrees clockwise from north. */
export function bearingDeg(a, b) {
  const f1 = a.lat * RAD;
  const f2 = b.lat * RAD;
  const d = (b.lon - a.lon) * RAD;
  const y = Math.sin(d) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(d);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/** The smallest angle between two bearings, 0 to 180. */
export const angleApart = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** How far a pulse reaches for a view this wide: { radiusM, city }. */
export function scanReach(viewKm) {
  const half = (Number.isFinite(viewKm) ? viewKm : 10_000) * 450;
  const city = viewKm <= SCAN_CITY_VIEW_KM;
  return {
    city,
    radiusM: Math.round(
      Math.max(SCAN_MIN_M, Math.min(half, city ? SCAN_CITY_MAX_M : SCAN_MAX_M)),
    ),
  };
}

/**
 * The records within radiusM of a point, nearest first.
 * @param {{ key: string, n: object, target?: object }[]} entries
 */
export function within(entries, at, radiusM) {
  const out = [];
  const dLat = radiusM / 110_000;
  for (const e of entries) {
    const lat = e.n?.position?.latitude;
    const lon = e.n?.position?.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat - at.lat) > dLat) continue;
    const distM = haversineM(at.lat, at.lon, lat, lon);
    if (distM <= radiusM) out.push({ ...e, lat, lon, distM });
  }
  return out.sort((a, b) => a.distM - b.distM);
}

/**
 * How exposed a point is to the cameras mapped round it.
 * @param {object[]} cams  normalized surveillance records
 * @returns {{ facing: number, maybe: number, near: number, alpr: number,
 *   level: 'NONE MAPPED'|'LOW'|'MEDIUM'|'HIGH' }}
 *   facing: cameras whose mapped view cone covers the point; maybe: in range
 *   with no facing mapped; near / alpr: cameras / plate readers within nearM
 */
export function exposureAt(cams, at, { nearM = 500 } = {}) {
  const r = { facing: 0, maybe: 0, near: 0, alpr: 0 };
  for (const n of cams) {
    const c = cameraCones(n);
    if (!c) continue;
    const d = haversineM(at.lat, at.lon, c.lat, c.lon);
    if (d > nearM) continue;
    r.near += 1;
    if (c.alpr) r.alpr += 1;
    if (d > c.rangeM) continue;
    if (c.ring) {
      r.maybe += 1;
      continue;
    }
    const b = bearingDeg(c, at);
    if (d < 2 || c.cones.some((k) => angleApart(b, k.headingDeg) <= k.fovDeg / 2))
      r.facing += 1;
  }
  const score = r.facing * 3 + r.maybe + Math.min(3, r.near / 8);
  r.level = !r.near ? 'NONE MAPPED' : score < 2 ? 'LOW' : score < 6 ? 'MEDIUM' : 'HIGH';
  return r;
}

/** Cameras and plate readers beside a route's line ([lon, lat] pairs). */
export function camerasAlong(line, cams) {
  const pos = (list) => list.map((n) => [n.position.latitude, n.position.longitude]);
  const seen = cams.filter((n) => cameraCones(n));
  // Each camera counts, even two on one pole (mergeM below any distance).
  const count = (list) =>
    signalsAlong(line, pos(list), { radiusM: ROUTE_CAMERA_M, mergeM: -1 }).length;
  return {
    cameras: count(seen),
    alpr: count(seen.filter((n) => n.meta.kind === 'alpr')),
  };
}

/**
 * The next camera to hop to.
 * @param {{ id: string, lat: number, lon: number }[]} cams
 * @param {{ lat: number, lon: number }} from
 * @param {{ bearing?: number|null, skip?: Set<string>, maxM?: number }} [opts]
 *   bearing: only cameras that way (within 60 degrees); null: the nearest one
 */
export function nextHop(
  cams,
  from,
  { bearing = null, skip = new Set(), maxM = 60_000 } = {},
) {
  let best = null;
  let bestScore = Infinity;
  for (const c of cams) {
    if (skip.has(c.id)) continue;
    const distM = haversineM(from.lat, from.lon, c.lat, c.lon);
    if (distM > maxM) continue;
    let score = distM;
    if (bearing !== null) {
      if (distM < 15) continue; // the same pole is no direction
      const off = angleApart(bearingDeg(from, c), bearing);
      if (off > 60) continue;
      score = distM * (1 + off / 40);
    }
    if (score < bestScore) {
      bestScore = score;
      best = { ...c, distM };
    }
  }
  return best;
}
