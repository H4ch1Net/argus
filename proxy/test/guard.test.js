// Who may use the proxy, and what an attacker's page, app or socket gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequestHandler } from '../lib/app.js';
import { loadConfig } from '../lib/config.js';
import { refuseForeign, originAllowed } from '../lib/guard.js';
import { acceptClass, sniffImage } from '../lib/relay.js';
import { GOOGLE_TILES_FEED, googleTileUrl, handleGoogleTiles } from '../lib/tiles.js';
import { createGovernor } from '../lib/governor.js';
import { validBBox } from '../lib/ais.js';

const LOCAL = loadConfig({}).cors;
const req = (headers) => ({ headers });

test('pages: ours, this machine and the home network; no other website', () => {
  const host = '127.0.0.1:8787';
  for (const origin of [
    'http://127.0.0.1:8787',
    'http://localhost:5173',
    'https://192.168.1.20:5173',
    'http://kali.local:5173',
  ])
    assert.equal(refuseForeign(req({ host, origin }), LOCAL), null, origin);
  for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1.evil.example'])
    assert.match(refuseForeign(req({ host, origin }), LOCAL), /not from an Argus page/);
  // An <img> or a script on a foreign page: no Origin, but marked.
  assert.match(
    refuseForeign(req({ host, 'sec-fetch-site': 'cross-site' }), LOCAL),
    /not from/,
  );
  // Tools send neither.
  assert.equal(refuseForeign(req({ host }), LOCAL), null);
  assert.equal(
    refuseForeign(req({ host, 'sec-fetch-site': 'same-origin' }), LOCAL),
    null,
  );
});

test('a public name rebound to this machine is refused; home names are not', () => {
  const rebound = { host: 'evil.example:8787', origin: 'http://evil.example:8787' };
  assert.match(refuseForeign(req(rebound), LOCAL), /PROXY_ALLOWED_ORIGINS/);
  for (const host of ['kali:8787', 'kali.lan', '[::1]:8787', 'box.tail1.ts.net:8787'])
    assert.equal(refuseForeign(req({ host }), LOCAL), null, host);
  const listed = loadConfig({ PROXY_ALLOWED_ORIGINS: 'https://argus.example' }).cors;
  const own = { host: 'argus.example', origin: 'https://argus.example' };
  assert.equal(refuseForeign(req(own), listed), null);
  assert.equal(
    originAllowed('https://evil.example', 'x', { allowAnyOrigin: true }),
    true,
  );
});

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('a foreign page is refused before any upstream is asked', async (t) => {
  let asked = 0;
  const up = await listen((_req, res) => {
    asked += 1;
    res.end('{}');
  });
  const proxy = await listen(
    createRequestHandler({
      config: loadConfig({}),
      feeds: [{ id: 'f', baseUrl: `http://127.0.0.1:${up.address().port}/` }],
    }),
  );
  t.after(() => (up.close(), proxy.close()));
  const url = `http://127.0.0.1:${proxy.address().port}/feed/f/x`;
  const bad = await fetch(url, { headers: { origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  assert.equal(asked, 0);
  assert.equal((await fetch(url)).status, 200);
  assert.equal(asked, 1);
});

test('rewording Accept does not make a cached question a new one', () => {
  assert.equal(acceptClass('application/json'), 'json');
  assert.equal(acceptClass('application/json;q=0.91, x/y'), 'json');
  assert.equal(acceptClass('*/*'), 'any');
  assert.equal(acceptClass('x/anything'), acceptClass(''));
  assert.notEqual(acceptClass('text/html'), acceptClass('application/json'));
});

test('the Google key only ever goes to Google, for a 3D tile', () => {
  const q = new URLSearchParams('session=abc&key=theirs&x=1');
  assert.equal(
    googleTileUrl('/tiles/google/v1/3dtiles/root.json', q).href,
    'https://tile.googleapis.com/v1/3dtiles/root.json?session=abc',
  );
  for (const p of [
    '/tiles/google.evil.example/x',
    '/tiles/google@evil.example/x',
    '/tiles/google/',
    '/tiles/google//evil.example/v1/3dtiles/x',
    '/tiles/google/v1/other',
    '/tiles/google/v1/3dtiles/../../v2/x',
    '/tiles/google/v1/3dtiles/%2e%2e/x',
  ])
    assert.equal(googleTileUrl(p, q), null, p);
});

test('tiles: no redirect with the key, a sandboxed answer, a daily budget', async () => {
  const governor = createGovernor([GOOGLE_TILES_FEED]);
  const asked = [];
  const run = async (answer) => {
    const out = {};
    const res = {
      writeHead: (status, headers) => Object.assign(out, { status, headers }),
      end: (body) => (out.body = String(body ?? '')),
    };
    await handleGoogleTiles(
      { method: 'GET', url: '/tiles/google/v1/3dtiles/root.json', headers: {} },
      res,
      {
        config: loadConfig({}),
        env: { GOOGLE_MAPS_API_KEY: 'K' },
        governor,
        fetchImpl: async (url, opts) => {
          asked.push([url.href, opts.redirect]);
          return answer();
        },
      },
    );
    return out;
  };
  const moved = await run(
    () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
  );
  assert.equal(moved.status, 502);
  assert.deepEqual(asked[0], [
    'https://tile.googleapis.com/v1/3dtiles/root.json?key=K',
    'manual',
  ]);
  const html = await run(
    () => new Response('<script>', { headers: { 'content-type': 'text/html' } }),
  );
  assert.match(html.headers['content-security-policy'], /sandbox/);
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  for (let i = 0; i < 29; i += 1) await run(() => new Response('{}'));
  const n = asked.length;
  assert.equal((await run(() => new Response('{}'))).status, 429);
  assert.equal(asked.length, n, 'nothing asked over the budget');
});

test('an AIS client box is a box, or nothing', () => {
  const ok = { lamin: 1, lomin: 2, lamax: 3, lomax: 4 };
  assert.deepEqual(validBBox({ ...ok, extra: 1 }), ok);
  for (const b of [
    null,
    {},
    { ...ok, lamin: 'x' },
    { ...ok, lamax: 91 },
    { ...ok, lomin: 5 },
  ])
    assert.equal(validBBox(b), null);
});

test('websockets: a bad or oversized message ends that socket, not the proxy', async (t) => {
  let ws;
  try {
    ws = await import('ws');
  } catch {
    t.skip('ws not installed');
    return;
  }
  const { WS_OPTIONS, guardUpgrades, routeUpgrade } = await import('../lib/wsRoutes.js');
  const server = await listen((_q, s) => s.end());
  const wss = new ws.WebSocketServer(WS_OPTIONS);
  routeUpgrade(server, '/ws/x', wss);
  guardUpgrades(server, (r) => refuseForeign(r, LOCAL));
  t.after(() => (wss.close(), server.close()));
  const url = `ws://127.0.0.1:${server.address().port}/ws/x`;
  const open = (opts) =>
    new Promise((resolve) => {
      const c = new ws.WebSocket(url, opts);
      c.on('open', () => resolve(c));
      c.on('error', (e) => resolve(e.message));
    });
  const c = await open();
  const closed = new Promise((r) => c.on('close', r));
  c.send('x'.repeat(5000));
  assert.equal(await closed, 1009);
  const raw = await open();
  const gone = new Promise((r) => raw.on('close', r));
  raw._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // not a frame
  await gone;
  assert.match(await open({ origin: 'https://evil.example' }), /403/);
  const again = await open();
  assert.equal(again.readyState, ws.WebSocket.OPEN);
  again.close();
});

test('an unnamed image is known by its bytes, a page is not one', () => {
  const pad = Buffer.alloc(20);
  assert.equal(
    sniffImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad])),
    'image/jpeg',
  );
  assert.equal(
    sniffImage(Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), pad])),
    'image/png',
  );
  assert.equal(sniffImage(Buffer.from('<!doctype html><script>')), null);
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8])), null);
});
