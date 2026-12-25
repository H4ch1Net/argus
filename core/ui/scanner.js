import './scanner.css';
import { h } from './dom.js';
import { section, createSwitch } from './controls.js';
import { scanReach, within, exposureAt } from '../scan/model.js';
import { levelFor } from '../scan/nodeIndex.js';
import { NODE_KINDS, nodeInfo } from '../layers/citynodes/kinds.js';
import { nodeName } from '../layers/citynodes/format.js';
import { kindInfo } from '../layers/surveillance/kinds.js';

// SCAN: a pulse from where you are (while the view follows you) or from the
// middle of the view. What it reaches is tagged on the map and summed up in a
// zone report: how many mapped cameras face the spot, the city nodes round it,
// the live contacts. The nodes it finds go into an index on this device (SYNC:
// the share of the sector's nodes you have found) that raises your access level.
//
// It reads what Argus already holds plus two public OpenStreetMap tiles; it
// contacts no device. GUARDRAIL: infrastructure and assets only, never people.

const NEAR_ROWS = 6;
const AUTO_MS = 5000;
const AUTO_M = 300; // AUTO SYNC finds what you pass this close
const OWN_LAYERS = new Set(['surveillance', 'citynodes', 'myplaces']);

const plural = (n, one, many = `${one}S`) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {{ centre: () => ({ lat: number, lon: number })|null, viewKm: () => number,
 *   following: () => ({ lat: number, lon: number })|null,
 *   contacts: () => { key: string, label: string, n: object, title: string }[],
 *   loadNodes: Function, loadCameras: Function, index: object, pulse: object,
 *   open: (item: object) => void, armTap: Function, notify: Function,
 *   formatDistance: (m: number) => string, onOpen?: () => void,
 *   autoSync?: boolean, onAutoSync?: (on: boolean) => void }} deps
 *   loadNodes / loadCameras: (at, radiusKm) => Promise<{ items, failed }>
 */
export function createScanner(deps) {
  const { centre, viewKm, index, pulse, armTap, notify, formatDistance } = deps;
  const title = h('span', {}, 'ZONE SCAN');
  const body = h('div.ct-scan__body.ct-scroll');
  const el = h(
    'div.ct-scan.ct-panel',
    { hidden: true, role: 'region', 'aria-label': 'Zone scan' },
    h(
      'div.ct-scan__head',
      {},
      title,
      h(
        'button.ct-scan__x',
        { type: 'button', title: 'Close', 'aria-label': 'Close', onclick: () => close() },
        '×',
      ),
    ),
    body,
  );
  let seq = 0;

  function close() {
    seq += 1;
    el.hidden = true;
    pulse.stop();
  }

  const line = (label, value, cls = '') =>
    h(`div.ct-scan__line${cls}`, {}, h('span', {}, label), h('b', {}, value));

  function row(item) {
    return h(
      'button.ct-row',
      { type: 'button', onclick: () => deps.open(item), title: 'Show it on the map' },
      h('span.ct-row__label', {}, item.title.toUpperCase()),
      h('span.ct-row__meta', {}, formatDistance(item.distM)),
    );
  }

  function paint(s) {
    title.textContent = `ZONE SCAN ${formatDistance(s.radiusM).toUpperCase()}`;
    body.innerHTML = '';
    if (s.city) {
      if (s.cameras) {
        const x = s.cameras;
        body.append(
          line('CAMERA EXPOSURE', x.level, x.level === 'HIGH' ? '.is-high' : ''),
          line('FACING THIS SPOT', String(x.facing) + (x.maybe ? ` (+${x.maybe}?)` : '')),
          line('CAMERAS IN 500 M', x.alpr ? `${x.near}, ${x.alpr} ALPR` : String(x.near)),
        );
      } else
        body.append(
          line('CAMERA EXPOSURE', s.camerasFailed ? 'MAP DATA BUSY' : 'SCANNING...'),
        );
      if (s.nodes) {
        const lv = levelFor(index.size);
        body.append(
          line(`SECTOR ${s.sector.id}`, `SYNC ${Math.round(s.sector.pct * 100)}%`),
          h(
            'div.ct-scan__bar',
            {},
            h('i', { style: { width: `${Math.round(s.sector.pct * 100)}%` } }),
          ),
          line(
            'CITY NODES',
            `${s.nodes.length}${s.fresh ? `, ${s.fresh} NEW` : ''}`,
            s.fresh ? '.is-ok' : '',
          ),
          line('ACCESS LEVEL', `${lv.level} ${lv.title}`),
        );
      } else
        body.append(line('CITY NODES', s.nodesFailed ? 'MAP DATA BUSY' : 'SCANNING...'));
    }
    if (s.counts.length) {
      body.append(h('div.ct-scan__sub', {}, 'CONTACTS'));
      body.append(
        h(
          'div.ct-scan__kinds',
          {},
          ...s.counts.map(([label, n]) =>
            h('span', {}, `${label.toUpperCase()} `, h('b', {}, String(n))),
          ),
        ),
      );
    } else if (!s.city) body.append(line('CONTACTS', 'NONE: TURN ON A LAYER'));
    if (s.nearest.length) {
      body.append(h('div.ct-scan__sub', {}, 'NEAREST'), ...s.nearest.map(row));
    }
  }

  /** Scan round a point (default: you while following, else the middle of the view). */
  async function scan(at = centre()) {
    if (!at) {
      notify({ title: 'NOTHING TO SCAN', body: 'Point the view at the ground first.' });
      return null;
    }
    const mine = (seq += 1);
    const { radiusM, city } = scanReach(viewKm());
    const live = within(
      deps.contacts().filter((c) => !city || !OWN_LAYERS.has(c.key)),
      at,
      radiusM,
    );
    const counts = new Map();
    for (const c of live) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
    const s = {
      radiusM,
      city,
      counts: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8),
      cameras: null,
      nodes: null,
      nearest: [],
    };
    let cams = [];
    const merge = (late = false) => {
      // City data can take longer than the pulse shows: run it again for it.
      if (late && pulse.age > 3000) pulse.start({ ...at, radiusM });
      const nodes = s.nodes ?? [];
      const all = [...live, ...nodes, ...cams].sort((a, b) => a.distM - b.distM);
      // The sector's nearest nodes too, past the pulse: where to scan next.
      s.nearest = [...(s.around ?? []), ...live]
        .sort((a, b) => a.distM - b.distM)
        .slice(0, NEAR_ROWS);
      pulse.tag(
        all.map((c) => ({
          lat: c.lat,
          lon: c.lon,
          alt: c.n.position.altitude,
          distM: c.distM,
          fresh: c.fresh,
          text: (c.tag ?? c.title).toUpperCase().slice(0, 26),
        })),
      );
      paint(s);
    };
    pulse.start({ ...at, radiusM });
    el.hidden = false;
    body.scrollTop = 0;
    deps.onOpen?.();
    merge();
    if (!city) return s;

    // The report opens at once; each half of the city data joins as it lands.
    const km = radiusM / 1000;
    const nodesDone = deps.loadNodes(at, km).then(
      ({ items, failed }) => {
        if (mine !== seq) return;
        s.nodesFailed = Boolean(failed) && !items.length;
        if (!s.nodesFailed) {
          s.around = within(
            items.map((n) => ({ key: 'citynodes', n, title: nodeName(n) })),
            at,
            Infinity,
          );
          const found = s.around.filter((f) => f.distM <= radiusM);
          const fresh = new Set(index.add(found.map((f) => f.n)).map((n) => n.id));
          s.nodes = found.map((f) => ({
            ...f,
            fresh: fresh.has(f.n.id),
            tag: nodeInfo(f.n.meta.kind).label,
          }));
          s.fresh = fresh.size;
          s.sector = index.sector(items, at);
          paintIndex();
        }
        merge(!s.nodesFailed);
      },
      () => {
        if (mine !== seq) return;
        s.nodesFailed = true;
        merge();
      },
    );
    const camsDone = deps.loadCameras(at, Math.max(km, 0.6)).then(
      ({ items, failed }) => {
        if (mine !== seq) return;
        s.camerasFailed = Boolean(failed) && !items.length;
        if (!s.camerasFailed) {
          s.cameras = exposureAt(items, at);
          cams = within(
            items.map((n) => ({
              key: 'surveillance',
              n,
              title: kindInfo(n.meta.kind).label,
            })),
            at,
            radiusM,
          );
        }
        merge(!s.camerasFailed);
      },
      () => {
        if (mine !== seq) return;
        s.camerasFailed = true;
        merge();
      },
    );
    await Promise.all([nodesDone, camsDone]);
    return s;
  }

  // ---------------------------------------------------------- the menu part
  const summary = h('div.ct-tool__summary');
  const kinds = h('div.ct-scan__kinds');
  function paintIndex() {
    const lv = levelFor(index.size);
    summary.textContent =
      `LEVEL ${lv.level} ${lv.title}: ${plural(index.size, 'NODE')} INDEXED` +
      (lv.next === null ? '' : `, ${lv.next} TO GO`);
    const k = index.kinds();
    kinds.replaceChildren(
      ...Object.entries(NODE_KINDS).map(([id, v]) =>
        h('span', {}, `${v.label.toUpperCase()} `, h('b', {}, String(k[id] ?? 0))),
      ),
    );
  }

  // AUTO SYNC: while the view follows you, nodes you pass join the index.
  let auto = Boolean(deps.autoSync);
  let busy = false;
  setInterval(async () => {
    const at = auto && !busy && !document.hidden ? deps.following() : null;
    if (!at) return;
    busy = true;
    try {
      const { items } = await deps.loadNodes(at, AUTO_M / 1000);
      const fresh = index.add(
        within(
          items.map((n) => ({ n })),
          at,
          AUTO_M,
        ).map((f) => f.n),
      );
      if (fresh.length) {
        paintIndex();
        const s = index.sector(items, at);
        notify({
          title: `${plural(fresh.length, 'NODE')} SYNCED`,
          body: `${nodeName(fresh[0])}. Sector ${s.id}: ${Math.round(s.pct * 100)}%.`,
          key: 'sync',
          level: 'low',
          timeoutMs: 3000,
        });
      }
    } catch {
      // asked again with the next look
    } finally {
      busy = false;
    }
  }, AUTO_MS);

  let arm = null;
  const reset = h(
    'button.ct-btn',
    {
      type: 'button',
      title: 'Forget every indexed node on this device',
      onclick: () => {
        if (arm) {
          clearTimeout(arm);
          arm = null;
          index.clear();
          paintIndex();
          reset.textContent = 'RESET';
          return;
        }
        reset.textContent = 'CONFIRM';
        arm = setTimeout(() => {
          arm = null;
          reset.textContent = 'RESET';
        }, 3000);
      },
    },
    'RESET',
  );
  const menu = section(
    'SCANNER',
    h(
      'div.ct-seg',
      {},
      h(
        'button.ct-btn',
        { type: 'button', title: 'Scan here (S)', onclick: () => scan() },
        'SCAN',
      ),
      h(
        'button.ct-btn',
        {
          type: 'button',
          title: 'Scan round a point you tap',
          onclick: () => armTap((p) => scan(p), 'TAP THE SPOT TO SCAN'),
        },
        'PICK SPOT',
      ),
      reset,
    ),
    summary,
    kinds,
    createSwitch({
      label: 'Auto sync',
      on: auto,
      title:
        'While the view follows you, index the city nodes you pass. Kept on this device only',
      onToggle: (on) => {
        auto = on;
        deps.onAutoSync?.(on);
      },
    }).el,
    h(
      'div.ct-section__note',
      {},
      'Mapped public infrastructure (OpenStreetMap). The index stays on this device.',
    ),
  );
  paintIndex();
  return { el, menu, scan, close };
}
