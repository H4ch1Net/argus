import { normalizeCityNodes } from './parse.js';
import { describeCityNode, cityNodeSearchText } from './format.js';
import { NODE_KINDS } from './kinds.js';
import { selectScope } from '../surveillance/select.js';
import { tiledNote } from '../overpass/tiles.js';
import { ink } from '../sdk/colors.js';

// CITY NETWORK: the infrastructure a city runs on, as mapped in OpenStreetMap
// (radio masts, exchanges, data centres, power, water, sirens, sensors). A
// static point layer, each tile fetched once and kept for a day (./parse.js).

/** @param {{ tier?: string, scope?: { anchor?: Function, view?: Function } }} [opts] */
export function createCityNodesDefinition({ tier, scope } = {}) {
  const maxEntities = tier === 'minimal' ? 800 : 2500;
  const styles = Object.fromEntries(
    Object.entries(NODE_KINDS).map(([k, v]) => [
      k,
      { glyph: v.glyph, pixelSize: v.px, color: ink(v.ink, 0.95) },
    ]),
  );
  return {
    id: 'citynodes',
    fetch: { mode: 'viewport' },
    statusNote: (_q, raw) => tiledNote(raw),
    interpolate: false,
    maxEntities,
    normalize: (raw) => normalizeCityNodes(raw),
    select: (list) =>
      selectScope(list, {
        mode: 'all',
        anchor: scope?.anchor?.() ?? null,
        view: scope?.view?.() ?? null,
        max: maxEntities,
      }).list,
    render: {
      renderType: 'point',
      style: (n) => styles[n.meta.kind] ?? styles.cabinet,
    },
    describe: (n) => describeCityNode(n),
    searchText: (n) => cityNodeSearchText(n),
  };
}
