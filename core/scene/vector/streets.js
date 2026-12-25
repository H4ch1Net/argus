// Street names as data, for a map that turns: names drawn into the map tiles
// (./render.js) stand on their heads when the map is heading up, so the car
// map draws them on the screen itself, upright (shell-car/streets.js). Here a
// decoded zoom-14 tile becomes short, nearly straight pieces of named road.
// Pure: it runs in the basemap worker, on the tile the map already decoded.

import { runs } from './render.js';

/** A straight road is cut into pieces this long at most: one place for a name each. */
export const PIECE_M = 260;
const EARTH_M = 40_075_016.686;

// Words on a US or UK road sign, as signs write them.
const SHORT = {
  AVENUE: 'AVE',
  BOULEVARD: 'BLVD',
  CIRCLE: 'CIR',
  COURT: 'CT',
  DRIVE: 'DR',
  EXPRESSWAY: 'EXPY',
  FREEWAY: 'FWY',
  HIGHWAY: 'HWY',
  LANE: 'LN',
  PARKWAY: 'PKWY',
  PLACE: 'PL',
  ROAD: 'RD',
  SQUARE: 'SQ',
  STREET: 'ST',
  TERRACE: 'TER',
  TURNPIKE: 'TPKE',
};
const COMPASS = {
  NORTH: 'N',
  SOUTH: 'S',
  EAST: 'E',
  WEST: 'W',
  NORTHEAST: 'NE',
  NORTHWEST: 'NW',
  SOUTHEAST: 'SE',
  SOUTHWEST: 'SW',
};

/** 'West Beverly Boulevard' -> 'W BEVERLY BLVD', as the sign over the junction has it. */
export function signName(name) {
  const words = String(name ?? '')
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean);
  const n = words.length;
  if (n < 2) return words.join(' ');
  return words
    .map((w, i) => {
      // A road type or a direction only where signs shorten it: at the end
      // ('AVENUE OF THE STARS' keeps its word), a direction also in front.
      const atEnd = i === n - 1 || (i === n - 2 && COMPASS[words[n - 1]]);
      if (i > 0 && atEnd && SHORT[w]) return SHORT[w];
      if ((i === 0 && !(n === 2 && SHORT[words[1]])) || (i === n - 1 && n > 2))
        return COMPASS[w] ?? w;
      return w;
    })
    .join(' ');
}

/**
 * Named road pieces of one decoded tile.
 * @param {object|null} tile decoded tile (mvt.js decodeTile)
 * @returns {{ text: string, cls: string, shield: boolean, m: number,
 *   a: [number, number], b: [number, number] }[]} a, b: its ends, [lat, lon];
 *   m: its length in metres; shield: `text` is a road number
 */
export function streetPieces(tile, x, y, z = 14) {
  const layer = tile?.transportation_name;
  if (!layer) return [];
  const k = 1 / (layer.extent || 4096);
  const n = 2 ** z;
  const latAt = (fy) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + fy)) / n))) * 180) / Math.PI;
  const lonAt = (fx) => ((x + fx) / n) * 360 - 180;
  const tileM = (EARTH_M * Math.cos((latAt(0.5) * Math.PI) / 180)) / n;
  const out = [];
  for (const f of layer.features) {
    if (f.type !== 2) continue;
    const p = f.props;
    const cls = p.class ?? '';
    if (cls === 'path' || cls === 'track' || cls === 'rail' || cls === 'ferry') continue;
    const big = cls === 'motorway' || cls === 'trunk';
    const ref = typeof p.ref === 'string' ? p.ref.split(';')[0].trim() : '';
    const name = p['name:latin'] || p.name_en || p['name:en'] || p.name || '';
    const shield = Boolean(ref) && (big || !name);
    const text = shield ? ref.toUpperCase() : signName(name);
    if (!text) continue;
    for (const r of runs(f.parts, k)) {
      const m = r.len * tileM;
      if (m < 12) continue;
      const parts = Math.max(1, Math.ceil(m / PIECE_M));
      for (let i = 0; i < parts; i += 1) {
        const at = (t) => [
          latAt(r.y0 + (r.y1 - r.y0) * t),
          lonAt(r.x0 + (r.x1 - r.x0) * t),
        ];
        out.push({
          text,
          cls,
          shield,
          m: m / parts,
          a: at(i / parts),
          b: at((i + 1) / parts),
        });
      }
    }
  }
  return out;
}
