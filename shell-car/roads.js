// Which road the vehicle is on, and which street names to show: pure (no
// Cesium, no DOM), unit tested in roads.test.js. The roads are the basemap's
// own named pieces (core/scene/vector/streets.js).

import { angleDelta, bearingDeg } from './model.js';

const M_PER_DEG = 111_195;
/** A road counts as the one being driven within this distance... */
const ON_ROAD_M = 22;
/** ...running within this angle of the course. */
const ALONG_DEG = 35;
/** The road already being driven is kept over a slightly nearer one. */
const STICKY_M = 9;

/** Distance in metres from a point to a piece of road. */
export function distanceToPiece(piece, lat, lon) {
  const k = Math.cos((lat * Math.PI) / 180) * M_PER_DEG;
  const ax = (piece.a[1] - lon) * k;
  const ay = (piece.a[0] - lat) * M_PER_DEG;
  const dx = (piece.b[1] - piece.a[1]) * k;
  const dy = (piece.b[0] - piece.a[0]) * M_PER_DEG;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + dx * t, ay + dy * t);
}

/**
 * The name of the road being driven, or null (off the map, a car park). A
 * street crossed at a junction is not it: the road has to run along the course.
 * @param {object[]} pieces
 * @param {{ lat: number, lon: number, heading?: number|null, accuracy?: number }} car
 * @param {string|null} current  the road shown now, kept when still plausible
 */
export function roadAt(pieces, car, current = null) {
  let best = null;
  let bestD = Infinity;
  const reach = ON_ROAD_M + Math.min(15, Math.max(0, (car.accuracy ?? 5) - 5));
  for (const p of pieces) {
    const d = distanceToPiece(p, car.lat, car.lon);
    if (d > reach) continue;
    if (Number.isFinite(car.heading)) {
      const off = Math.abs(
        angleDelta(car.heading, bearingDeg(p.a[0], p.a[1], p.b[0], p.b[1])),
      );
      if (Math.min(off, 180 - off) > ALONG_DEG) continue;
    }
    const score = d - (p.text === current ? STICKY_M : 0);
    if (score < bestD) {
      bestD = score;
      best = p.text;
    }
  }
  return best;
}

const RANK = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2 };
export const rankOf = (cls) => RANK[cls] ?? (cls === 'service' ? 0 : 1);

/**
 * Which names to draw, and where: the bigger road and the nearer first, a name
 * once per stretch of screen, none over another or over what must stay clear.
 * Names already on screen go first, so they do not flicker as the map moves.
 * @param {{ key: string, text: string, rank: number, x: number, y: number,
 *   angle: number, w: number, near: number, kept: boolean }[]} candidates
 *   w: the text's width; near: 0 (at the vehicle) to 1 (the edge of the view)
 * @param {{ max: number, h: number, apart: number, clear: number[][] }} opts
 *   clear: boxes [x0, y0, x1, y1] to stay out of
 */
export function chooseNames(candidates, { max = 12, h = 16, apart = 230, clear = [] }) {
  const order = candidates
    .map((c) => ({ c, score: c.rank * 0.5 - c.near * 2 + (c.kept ? 3 : 0) }))
    .sort((a, b) => b.score - a.score);
  const boxes = [...clear];
  const placed = new Map(); // name -> [[x, y], ...]
  const out = [];
  for (const { c } of order) {
    if (out.length >= max) break;
    const cos = Math.abs(Math.cos(c.angle));
    const sin = Math.abs(Math.sin(c.angle));
    const bw = (c.w * cos + h * sin) / 2 + 3;
    const bh = (c.w * sin + h * cos) / 2 + 2;
    const box = [c.x - bw, c.y - bh, c.x + bw, c.y + bh];
    if (
      boxes.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])
    )
      continue;
    const same = placed.get(c.text) ?? [];
    if (same.some(([x, y]) => Math.hypot(x - c.x, y - c.y) < apart)) continue;
    same.push([c.x, c.y]);
    placed.set(c.text, same);
    boxes.push(box);
    out.push(c);
  }
  return out;
}

/** A road's direction on screen turned so its name reads left to right. */
export function uprightAngle(angle) {
  if (angle > Math.PI / 2) return angle - Math.PI;
  if (angle <= -Math.PI / 2) return angle + Math.PI;
  return angle;
}
