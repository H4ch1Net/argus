// What a mapped piece of city infrastructure IS, from its OSM tags: the ctOS
// "nodes" a city runs on (radio masts, exchanges, substations, water, sirens,
// sensors). Pure, shared by the layer, its cards and the scanner (core/scan).
//
// GUARDRAIL: where public infrastructure is mapped and what it is tagged as.
// Nothing here contacts, probes or identifies a device or a person.

/** glyph: core/ui/glyphs.js; px: marker size; ink: core/ui/palette.js INK. */
export const NODE_KINDS = Object.freeze({
  radio: { label: 'Radio mast', glyph: 'mast', px: 15, ink: 'white' },
  exchange: { label: 'Telecom exchange', glyph: 'frame', px: 13, ink: 'cyan' },
  datacenter: { label: 'Data centre', glyph: 'frame', px: 14, ink: 'cyan' },
  plant: { label: 'Power plant', glyph: 'bolt', px: 16, ink: 'mint' },
  substation: { label: 'Substation', glyph: 'bolt', px: 13, ink: 'mint' },
  water: { label: 'Water works', glyph: 'square', px: 11, ink: 'teal' },
  siren: { label: 'Warning siren', glyph: 'acoustic', px: 14, ink: 'white' },
  sensor: { label: 'Monitoring station', glyph: 'pulse', px: 13, ink: 'pale' },
  cabinet: { label: 'Street cabinet', glyph: 'square', px: 8, ink: 'muted' },
});

const low = (v) =>
  String(v ?? '')
    .trim()
    .toLowerCase();

const CABINETS = /telecom|traffic_control|traffic_monitoring|power/;

/** A key of NODE_KINDS, or null for something this layer does not map. */
export function nodeKindOf(tags = {}) {
  const mm = low(tags.man_made);
  const telecom = low(tags.telecom);
  const power = low(tags.power);
  if (telecom === 'data_center' || low(tags.building) === 'data_center')
    return 'datacenter';
  if (telecom === 'exchange') return 'exchange';
  if (power === 'plant') return 'plant';
  if (power === 'substation') return 'substation';
  if (low(tags.emergency) === 'siren') return 'siren';
  const radio =
    mm === 'communications_tower' ||
    low(tags['tower:type']) === 'communication' ||
    Object.keys(tags).some((k) => k.startsWith('communication:') && tags[k] !== 'no');
  if (radio) return 'radio';
  if (mm === 'monitoring_station') return 'sensor';
  if (mm === 'water_tower' || mm === 'pumping_station' || mm === 'water_works')
    return 'water';
  if (mm === 'street_cabinet' && CABINETS.test(low(tags.street_cabinet)))
    return 'cabinet';
  return null;
}

export const nodeInfo = (kind) => NODE_KINDS[kind] ?? NODE_KINDS.cabinet;
