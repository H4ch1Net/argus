// CORS shim (proxy job 3). Many public feeds send no CORS headers, so the
// browser cannot read them directly. The proxy adds them, for Argus's own
// pages (lib/guard.js originAllowed): the data is public, but the budgets
// behind it and what a home receiver hears are not every website's business.
// The browser never needs to send credentials: we do NOT set
// Access-Control-Allow-Credentials.

import { originAllowed } from './guard.js';

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {{ allowAnyOrigin: boolean, origins: string[] }} policy
 * @returns {Record<string,string>}
 */
export function corsHeaders(req, policy) {
  const origin = req.headers.origin;
  const headers = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type, Accept',
    'access-control-max-age': '600',
  };

  if (policy.allowAnyOrigin) {
    headers['access-control-allow-origin'] = origin || '*';
    headers['vary'] = 'Origin';
  } else if (origin && originAllowed(origin, req.headers.host, policy)) {
    headers['access-control-allow-origin'] = origin;
    headers['vary'] = 'Origin';
  }
  // If the origin is not allowed, we simply omit the allow-origin header and the
  // browser blocks the read. The upstream request is not made for preflight.

  return headers;
}

/**
 * Answer a CORS preflight (OPTIONS) request.
 */
export function handlePreflight(req, res, policy) {
  res.writeHead(204, corsHeaders(req, policy));
  res.end();
}
