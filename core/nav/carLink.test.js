import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCarLink, readCarState } from './carLink.js';

test('outside the Android app there is no car', () => {
  const link = createCarLink();
  assert.equal(link.available, false);
  assert.equal(link.send({ lat: 1, lon: 2 }), null);
  assert.equal(link.state.connected, false);
  link.refresh();
  link.end();
});

test('a destination goes to the car, with the highway choice', () => {
  const sent = [];
  const bridge = {};
  const link = createCarLink({
    bridge,
    host: {
      sendToCar: (j) => {
        sent.push(JSON.parse(j));
        return 'car';
      },
      carState: () => '{"connected":true}',
      endCarRoute: () => sent.push('end'),
    },
  });
  assert.equal(link.available, true);
  assert.equal(link.state.connected, true);
  assert.equal(
    link.send(
      { lat: 33.7, lon: -116.2, name: 'Home', detail: 'x' },
      { avoidHighways: true },
    ),
    'car',
  );
  assert.deepEqual(sent[0], {
    place: { lat: 33.7, lon: -116.2, name: 'Home', detail: 'x' },
    avoidHighways: true,
  });
  // A dropped pin without a name goes by its coordinates; a bad one not at all.
  link.send({ lat: 33.7, lon: -116.2 });
  assert.equal(sent[1].place.name, '33.70000, -116.20000');
  assert.equal(link.send({ lat: NaN, lon: 1 }), null);
  link.end();
  assert.equal(sent.at(-1), 'end');
});

test('the car says where it is driving, and stops saying it', () => {
  const bridge = {};
  const seen = [];
  const link = createCarLink({
    bridge,
    host: { sendToCar: () => 'saved', carState: () => null },
  });
  link.subscribe((s) => seen.push(s));
  bridge.car(
    JSON.stringify({
      connected: true,
      nav: {
        status: 'navigating',
        destination: { name: 'Work' },
        eta: 5,
        distanceRemainingM: 900,
        durationRemainingS: 60,
      },
    }),
  );
  assert.deepEqual(seen[0].nav, {
    status: 'navigating',
    name: 'Work',
    eta: 5,
    distanceRemainingM: 900,
    durationRemainingS: 60,
  });
  bridge.car('{"connected":true,"nav":{"status":"idle"}}');
  assert.equal(link.state.nav, null);
  bridge.car('{"connected":false,"waiting":"Work"}');
  assert.equal(link.state.waiting, 'Work');
  assert.equal(readCarState('not json').connected, false);
});

test('an app that refuses or throws is no crash', () => {
  const link = createCarLink({
    host: {
      sendToCar: () => {
        throw new Error('gone');
      },
    },
  });
  assert.equal(link.send({ lat: 1, lon: 1 }), null);
  link.refresh();
});
