// City network nodes from OpenStreetMap: the Overpass query, the parser and the
// tiled source. Pure (no Cesium). One tile loader serves the layer and the
// scanner (core/scan), so a scan with the layer off costs nothing twice.

import {
  bboxText,
  createTileLoader,
  createTiledSource,
  overpassFetcher,
} from '../overpass/tiles.js';
import { nodeKindOf } from './kinds.js';

export const NODES_TILE_DEG = 0.1;
export const NODES_TTL_MS = 24 * 60 * 60 * 1000;
export const NODES_MAX_TILES = 24;
export const NODES_VIEW_TILES = 9;
/** The view (square root of its area, km) above which nothing loads. */
export const NODES_MAX_VIEW_KM = 40;
const TILE_CAP = 4000;

/** Overpass QL for one tile. */
export function cityNodesQuery(bbox) {
  const b = bboxText(bbox);
  return (
    `[out:json][timeout:25];(` +
    `nwr["man_made"~"^(communications_tower|monitoring_station|water_tower|pumping_station|water_works)$"](${b});` +
    `nwr["tower:type"="communication"](${b});` +
    `nwr["communication:mobile_phone"](${b});` +
    `nwr["telecom"~"^(exchange|data_center)$"](${b});` +
    `nwr["power"~"^(substation|plant)$"](${b});` +
    `node["emergency"="siren"](${b});` +
    `node["man_made"="street_cabinet"](${b});` +
    `);out center ${TILE_CAP};`
  );
}

/** Overpass JSON -> { id, type, position, meta: { tags, kind, osmType, osmId } }. */
export function parseCityNodes(json) {
  const out = [];
  const seen = new Set();
  for (const e of Array.isArray(json?.elements) ? json.elements : []) {
    const lat = e?.lat ?? e?.center?.lat;
    const lon = e?.lon ?? e?.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const id = `${e.type}/${e.id}`;
    const tags = e.tags || {};
    const kind = nodeKindOf(tags);
    if (!kind || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      type: 'citynode',
      position: { longitude: lon, latitude: lat, altitude: 0 },
      meta: { tags, kind, osmType: e.type, osmId: e.id },
    });
  }
  return out;
}

/** A tiled pass ({ items }) or raw Overpass JSON (the dev mock) -> records. */
export function normalizeCityNodes(raw) {
  return Array.isArray(raw?.items) ? raw.items : parseCityNodes(raw);
}

export function createCityNodesLoader({ proxyClient, fetchTile }) {
  return createTileLoader({
    fetchTile: fetchTile ?? overpassFetcher(proxyClient, cityNodesQuery),
    parse: parseCityNodes,
    tileDeg: NODES_TILE_DEG,
    ttlMs: NODES_TTL_MS,
    maxTiles: NODES_MAX_TILES,
  });
}

export function createCityNodesSource(loader, { anchor, onUpdate } = {}) {
  return createTiledSource(loader, {
    maxViewKm: NODES_MAX_VIEW_KM,
    maxViewTiles: NODES_VIEW_TILES,
    anchor,
    onUpdate,
  });
}
