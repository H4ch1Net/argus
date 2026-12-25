// The SYNC record: which mapped city nodes you have scanned, kept on this
// device only (localStorage) and never sent anywhere. Sectors are the node
// layer's own 0.1 degree tiles; a sector's sync is the share of its mapped
// nodes you have indexed. Pure apart from the injected storage.

import { NODES_TILE_DEG } from '../layers/citynodes/parse.js';

const KEY = 'argus.nodeIndex';
const MAX = 20_000;

/** Access levels: [nodes indexed, title]. */
export const LEVELS = Object.freeze([
  [0, 'VISITOR'],
  [25, 'TECHNICIAN'],
  [100, 'OPERATOR'],
  [250, 'ANALYST'],
  [600, 'ENGINEER'],
  [1500, 'ADMIN'],
  [4000, 'ARCHITECT'],
  [10_000, 'ROOT'],
]);

/** { level, title, next: nodes still to go, or null at the top } */
export function levelFor(count) {
  let i = 0;
  while (i + 1 < LEVELS.length && count >= LEVELS[i + 1][0]) i += 1;
  const up = LEVELS[i + 1];
  return { level: i, title: LEVELS[i][1], next: up ? up[0] - count : null };
}

const cell = (deg) => Math.floor(deg / NODES_TILE_DEG + 1e-9);

/** The sector a point is in: "34.0N 118.4W" (its south-west corner). */
export function sectorOf({ lat, lon }) {
  const la = cell(lat) * NODES_TILE_DEG;
  const lo = cell(lon) * NODES_TILE_DEG;
  return (
    `${Math.abs(la).toFixed(1)}${la < 0 ? 'S' : 'N'} ` +
    `${Math.abs(lo).toFixed(1)}${lo < 0 ? 'W' : 'E'}`
  );
}

/** @param {{ getItem: Function, setItem: Function, removeItem: Function }|null} storage */
export function createNodeIndex(storage) {
  let map = new Map(); // node id -> kind
  try {
    const raw = JSON.parse(storage?.getItem(KEY) ?? 'null');
    if (Array.isArray(raw?.nodes))
      map = new Map(
        raw.nodes
          .filter(
            (e) =>
              Array.isArray(e) && e.every((x) => typeof x === 'string' && x.length < 40),
          )
          .slice(-MAX),
      );
  } catch {
    // unreadable: start again
  }
  const save = () => {
    try {
      storage?.setItem(KEY, JSON.stringify({ v: 1, nodes: [...map] }));
    } catch {
      // storage full or blocked: this session still counts
    }
  };
  return {
    get size() {
      return map.size;
    },
    has: (id) => map.has(id),
    /** Index nodes; returns the ones that were new. */
    add(nodes) {
      const fresh = nodes.filter((n) => !map.has(n.id));
      if (!fresh.length) return fresh;
      for (const n of fresh) map.set(n.id, n.meta.kind);
      while (map.size > MAX) map.delete(map.keys().next().value);
      save();
      return fresh;
    },
    /** Sync of the sector a point is in, given every node known round it. */
    sector(nodes, at) {
      const id = sectorOf(at);
      const all = nodes.filter(
        (n) => sectorOf({ lat: n.position.latitude, lon: n.position.longitude }) === id,
      );
      const done = all.filter((n) => map.has(n.id)).length;
      return { id, done, total: all.length, pct: all.length ? done / all.length : 0 };
    },
    /** Indexed nodes per kind. */
    kinds() {
      const out = {};
      for (const k of map.values()) out[k] = (out[k] ?? 0) + 1;
      return out;
    },
    clear() {
      map = new Map();
      try {
        storage?.removeItem(KEY);
      } catch {
        // nothing kept
      }
    },
  };
}
