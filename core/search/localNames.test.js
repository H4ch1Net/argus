import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsk, streetOf, matchNames, metresToLine } from './localNames.js';

test('what a spoken place says: its name, and the street, town or address', () => {
  const cases = {
    Costco: { name: 'Costco' },
    'Starbucks on Washington Street': { name: 'Starbucks', road: 'Washington Street' },
    'Shell at Highway 111': { name: 'Shell', road: 'Highway 111' },
    'Target in La Quinta': { name: 'Target', town: 'La Quinta' },
    'Home Depot, Indio, CA': { name: 'Home Depot', town: 'Indio, CA' },
    'Walmart Supercenter, 79295 CA-111, La Quinta, CA 92253, USA': {
      name: 'Walmart Supercenter',
      address: '79295 CA-111, La Quinta, CA 92253',
    },
    'Jack in the Box': { name: 'Jack in the Box' },
    '81719 Dr Carreon Blvd, Indio, CA 92201': {
      name: '81719 Dr Carreon Blvd, Indio, CA 92201',
    },
  };
  for (const [q, want] of Object.entries(cases)) assert.deepEqual(parseAsk(q), want, q);
});

const AT = { lat: 33.72, lon: -116.21 };
const M = 1 / 111_195;
const road = (names, cls, dLat, extra = {}) => ({
  names,
  ref: '',
  network: '',
  cls,
  coords: [
    [AT.lat + dLat * M, AT.lon - 0.01],
    [AT.lat + dLat * M, AT.lon + 0.01],
  ],
  ...extra,
});

test('the street of a place: the main road over a back street, never the motorway', () => {
  assert.ok(Math.abs(metresToLine(AT, road(['x'], 'primary', 100).coords) - 100) < 1);
  assert.equal(
    streetOf(AT, [
      road(['Back Lane'], 'minor', 70),
      road(['Main Street'], 'primary', 100),
    ]),
    'Main Street',
  );
  assert.equal(
    streetOf(AT, [road(['I 10'], 'motorway', 90), road(['Avenue 42'], 'secondary', 120)]),
    'Avenue 42',
  );
  assert.equal(streetOf(AT, [road(['Far Street'], 'minor', 900)]), '');
  // A numbered highway goes by its number, not its memorial name.
  const hwy = road(['Sonny Bono Memorial Freeway'], 'primary', 30, {
    ref: '111',
    network: 'us-state',
  });
  assert.equal(streetOf(AT, [hwy]), 'Highway 111');
});

test('names: exact first, nearest first, a store and its own pump once', () => {
  const p = (name, m) => ({ name, cls: '', sub: '', lat: AT.lat + m * M, lon: AT.lon });
  const out = matchNames(
    [p('Costco Gasoline', 5050), p('Costco', 5000), p('Costco', 900), p('Coster', 10)],
    'costco',
    AT,
  );
  assert.deepEqual(
    out.map((x) => [x.name, Math.round(x.distM / 100)]),
    [
      ['Costco', 9],
      ['Costco', 50],
    ],
  );
});
