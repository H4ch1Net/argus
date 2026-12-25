// Dev-only mock: Overpass-shaped city nodes in the asked box. Dev-gated and
// dynamic-imported.

const KINDS = [
  {
    man_made: 'mast',
    'tower:type': 'communication',
    'communication:mobile_phone': 'yes',
  },
  { power: 'substation', voltage: '66000;11000', operator: 'City Power' },
  { telecom: 'exchange', name: 'Central exchange' },
  { emergency: 'siren' },
  { man_made: 'monitoring_station', name: 'Air monitor' },
  { man_made: 'water_tower' },
  { man_made: 'street_cabinet', street_cabinet: 'traffic_control' },
];

/** The same nodes for the same box every time. */
export function mockCityNodes(b, count = 21) {
  let s = Math.abs(Math.round((b.lamin * 7919 + b.lomin * 104729) * 1000)) % 233280;
  const rand = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  const base = 2_000_000_000 + s * 100;
  return {
    elements: Array.from({ length: count }, (_, i) => ({
      type: 'node',
      id: base + i,
      lat: b.lamin + rand() * (b.lamax - b.lamin),
      lon: b.lomin + rand() * (b.lomax - b.lomin),
      tags: KINDS[i % KINDS.length],
    })),
  };
}
