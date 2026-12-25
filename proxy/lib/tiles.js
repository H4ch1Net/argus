// Google Photorealistic 3D Tiles broker (proxy job 1: key broker, applied to a
// tile stream instead of a REST feed).
//
// The Google Maps Platform key is server-side only; the browser talks to
// /tiles/google/v1/3dtiles/... and the proxy forwards to tile.googleapis.com
// with ?key= injected. Host and path are pinned and checked again on the built
// URL, redirects are not followed, and only the session travels in the query:
// the key can go nowhere else.
//
// Google returns tileset JSON whose child/content URIs are root-absolute
// ("/v1/3dtiles/..."). Those would resolve against the proxy origin and lose the
// /tiles/google prefix, breaking traversal, so JSON responses are rewritten to
// keep the prefix. Binary tile content (glTF/GLB) passes through untouched.
//
// Without GOOGLE_MAPS_API_KEY the broker returns a clear 502 so the terrain
// toggle degrades honestly rather than appearing to work.

import { corsHeaders } from './cors.js';
import { SAFE_HEADERS, readUpstream, sendJson } from './respond.js';

const GOOGLE_TILES_ORIGIN = 'https://tile.googleapis.com';
const PREFIX = '/tiles/google';
/** What the router matches: with the slash, or 'google.evil.example' would. */
export const TILES_PREFIX = `${PREFIX}/`;
const TILE_PATH = /^\/v1\/3dtiles\/[\w./~-]+$/;
const MAX_TILE = 32 * 1024 * 1024;

/**
 * The broker's budget (lib/governor.js). Google bills per root tileset (a
 * session of up to three hours) with the first 1,000 a month free: 30 a day
 * stays inside that. The tiles of a session cost nothing more; their rate is
 * held to what one busy view asks for.
 */
export const GOOGLE_TILES_FEED = Object.freeze({
  id: 'google-tiles',
  governor: {
    ratePerMinute: 6000,
    creditBudget: 30,
    creditWindowMs: 24 * 60 * 60 * 1000,
    creditCost: (path) => (path === '/v1/3dtiles/root.json' ? 1 : 0),
  },
});

/**
 * Rewrite root-absolute Google tile URIs so they keep the /tiles/google prefix,
 * so Cesium follows children back through the proxy. Pure and unit-testable.
 * @param {string} text a tileset JSON body
 */
export function rewriteTilesetUris(text) {
  // Match "/v1/..." occurrences that are not already prefixed. Google's URIs all
  // begin at /v1/3dtiles; keeping this narrow avoids touching unrelated strings.
  return text.replace(/"\/v1\//g, `"${PREFIX}/v1/`);
}

/**
 * The upstream URL for a request path and query, without the key; null when it
 * is not a Google 3D tile.
 */
export function googleTileUrl(pathname, searchParams) {
  if (!pathname.startsWith(TILES_PREFIX)) return null;
  const sub = pathname.slice(PREFIX.length);
  if (!TILE_PATH.test(sub)) return null;
  const target = new URL(sub, GOOGLE_TILES_ORIGIN);
  if (target.origin !== GOOGLE_TILES_ORIGIN || !TILE_PATH.test(target.pathname))
    return null;
  const session = searchParams.get('session');
  if (session) target.searchParams.set('session', session);
  return target;
}

/**
 * Handle a /tiles/google/... request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ config: object, env?: NodeJS.ProcessEnv, governor?: object|null,
 *   fetchImpl?: typeof fetch }} ctx
 */
export async function handleGoogleTiles(
  req,
  res,
  { config, env = process.env, governor = null, fetchImpl = fetch },
) {
  const cors = corsHeaders(req, config.cors);
  try {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'GET only' }, cors);
      return;
    }
    const url = new URL(req.url, 'http://proxy.local');
    const target = googleTileUrl(url.pathname, url.searchParams);
    if (!target) {
      sendJson(res, 403, { error: 'not a Google 3D tile' }, cors);
      return;
    }
    const key = env.GOOGLE_MAPS_API_KEY;
    if (!key) {
      sendJson(
        res,
        502,
        { error: 'photorealistic tiles not configured: missing GOOGLE_MAPS_API_KEY' },
        cors,
      );
      return;
    }
    const verdict = governor?.acquire(GOOGLE_TILES_FEED.id, target.pathname);
    if (verdict && !verdict.ok) {
      sendJson(res, verdict.status, { error: verdict.message }, cors);
      return;
    }
    target.searchParams.set('key', key);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let up;
    let buf;
    try {
      up = await fetchImpl(target, {
        headers: { accept: req.headers['accept'] || '*/*' },
        signal: controller.signal,
        redirect: 'manual',
      });
      if (up.status >= 300 && up.status < 400) throw new Error('redirect refused');
      buf = await readUpstream(up, MAX_TILE, () => new Error('tile too large'));
    } catch (err) {
      governor?.refund(GOOGLE_TILES_FEED.id, verdict);
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const ct = up.headers.get('content-type') || '';
    // Rewrite tileset JSON so child URIs keep flowing through the proxy.
    if (ct.includes('json')) {
      buf = Buffer.from(rewriteTilesetUris(buf.toString('utf8')), 'utf8');
    }

    const outHeaders = { ...cors, ...SAFE_HEADERS, 'content-length': buf.length };
    if (ct) outHeaders['content-type'] = ct;
    const cc = up.headers.get('cache-control');
    if (cc) outHeaders['cache-control'] = cc;

    res.writeHead(up.status, outHeaders);
    res.end(buf);
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 502, { error: `tiles upstream failed: ${err.name || 'error'}` }, cors);
  }
}
