// Who may use the proxy: the app's own pages and tools on this machine or the
// home network, not any website open in the same browser. The proxy answers on
// 127.0.0.1, which every page a browser shows can reach; without this check a
// page could read the feeds, spend the metered budgets (Shodan, TomTom) and
// listen to the push streams.
//
//   - a page's requests carry its origin: ours, one on this machine or the
//     LAN (the dev server, the phone's app using a proxy at home), or one
//     listed in PROXY_ALLOWED_ORIGINS
//   - an <img> or a script on a foreign page sends no Origin, but the browser
//     marks it Sec-Fetch-Site: cross-site
//   - a public name that rebinds to 127.0.0.1 is same-origin with itself: its
//     Host is not one this machine goes by
//   - no Origin and no marks: a tool (curl, the terminal shell), allowed

import os from 'node:os';

/** Hostname of a Host header or a URL's host ('[::1]:8787' -> '::1'). */
function hostnameOf(host) {
  const h = String(host || '').toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.split(':')[0].replace(/\.$/, '');
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LOCAL_SUFFIX = /\.(local|lan|home|internal|localdomain|home\.arpa|ts\.net)$/;

/** This machine, an address, or a name only a home network or a tailnet answers. */
function localName(name) {
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (IPV4.test(name) || name.includes(':')) return true;
  if (!name.includes('.') || LOCAL_SUFFIX.test(name)) return true;
  return name === os.hostname().toLowerCase();
}

/** An IP address nobody on the internet can hold a website on. */
function privateAddress(name) {
  if (name === 'localhost' || name === '::1' || /^f[cd]|^fe80:/.test(name)) return true;
  if (!IPV4.test(name)) return false;
  const [a, b] = name.split('.').map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Whether a page of this origin may read the proxy's answers. */
export function originAllowed(origin, host, policy) {
  if (policy.allowAnyOrigin) return true;
  if (policy.origins.includes(origin)) return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false; // 'null' (a sandboxed frame, a file) and garbage
  }
  if (url.host === String(host || '').toLowerCase()) return true;
  const name = hostnameOf(url.host);
  return privateAddress(name) || name.endsWith('.local');
}

/**
 * Why a request is refused, or null.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ allowAnyOrigin: boolean, origins: string[] }} policy
 */
export function refuseForeign(req, policy) {
  if (policy.allowAnyOrigin) return null;
  const { host, origin } = req.headers;
  const named = policy.origins.some((o) => {
    try {
      return new URL(o).host === host;
    } catch {
      return false;
    }
  });
  if (host && !named && !localName(hostnameOf(host)))
    return `this proxy is not known as ${hostnameOf(host)}: add its address to PROXY_ALLOWED_ORIGINS`;
  if (origin !== undefined)
    return originAllowed(origin, host, policy)
      ? null
      : 'not from an Argus page (PROXY_ALLOWED_ORIGINS lists others)';
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'not from an Argus page';
  return null;
}
