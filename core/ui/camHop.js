import './scanner.css';
import { h } from './dom.js';
import { section } from './controls.js';
import { nextHop } from '../scan/model.js';

// CAMERA HOP: look through the nearest public traffic camera, then jump to the
// next one north, south, east or west of it, or let it move on by itself. The
// map follows. The stills are the ones the road agencies publish.
//
// GUARDRAIL: display only. Nothing reads, measures or analyses a still.

const PATROL_MS = 9000;
const WAIT_MS = 15_000; // for the camera layer's first answer
const SEEN = 30;

/**
 * @param {{ cameras: () => { id: string, lat: number, lon: number, target: object,
 *   image: () => object|null, title: string, detail: string }[],
 *   ensure: () => Promise<void>, centre: () => ({ lat: number, lon: number })|null,
 *   loadStill: Function, flyTo: Function, select: Function, notify: Function,
 *   formatDistance: Function, onOpen?: () => void }} deps
 */
export function createCamHop(deps) {
  const { cameras, loadStill, notify, formatDistance } = deps;
  let at = null; // the camera on screen
  let seen = [];
  let still = null;
  let abort = null;
  let timer = null;
  let patrol = false;
  let seq = 0;

  const title = h('span', {}, 'CAMERA HOP');
  const img = h('img', { alt: '', hidden: true });
  const note = h('div.ct-hop__note', {}, '');
  const detail = h('span', {}, '');
  const dist = h('span', {}, '');
  const key = (label, name, fn) =>
    h(
      'button.ct-btn',
      { type: 'button', title: name, 'aria-label': name, onclick: fn },
      label,
    );
  const auto = key('AUTO', 'Move on every few seconds', () => setPatrol(!patrol));
  const el = h(
    'div.ct-hop.ct-panel',
    { hidden: true, role: 'region', 'aria-label': 'Camera hop' },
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
    h('div.ct-hop__still', {}, img, note),
    h('div.ct-hop__meta', {}, detail, dist),
    h(
      'div.ct-hop__keys',
      {},
      key('W', 'Next camera to the west', () => hop(270)),
      key('N', 'Next camera to the north', () => hop(0)),
      key('S', 'Next camera to the south', () => hop(180)),
      key('E', 'Next camera to the east', () => hop(90)),
      key('NEXT', 'The nearest one not seen yet', () => hop(null)),
      auto,
    ),
  );

  function setPatrol(on) {
    patrol = on;
    auto.setAttribute('aria-pressed', String(on));
    clearTimeout(timer);
    if (on) timer = setTimeout(step, PATROL_MS);
  }
  function step() {
    if (!patrol || el.hidden) return;
    if (!document.hidden) hop(null);
    if (patrol) timer = setTimeout(step, PATROL_MS);
  }

  function dropStill() {
    abort?.abort();
    abort = null;
    still?.revoke();
    still = null;
    img.hidden = true;
    img.removeAttribute('src');
    img.classList.remove('is-in');
  }

  function close() {
    seq += 1;
    setPatrol(false);
    dropStill();
    at = null;
    seen = [];
    el.hidden = true;
  }

  async function show(cam) {
    const mine = (seq += 1);
    at = cam;
    seen = [...seen.filter((id) => id !== cam.id), cam.id].slice(-SEEN);
    dropStill();
    title.textContent = cam.title.toUpperCase();
    title.title = cam.title;
    detail.textContent = cam.detail.toUpperCase();
    dist.textContent = Number.isFinite(cam.distM) ? `+${formatDistance(cam.distM)}` : '';
    note.textContent = 'CONNECTING...';
    note.hidden = false;
    deps.flyTo(cam);
    deps.select(cam.target);
    const image = cam.image();
    if (!image) {
      note.textContent = 'NO STILL PUBLISHED';
      return;
    }
    const ctl = (abort = new AbortController());
    try {
      const got = await loadStill(image, { signal: ctl.signal });
      if (mine !== seq) return got.revoke();
      still = got;
      img.src = got.url;
      img.alt = `Latest still of ${cam.title}`;
      img.hidden = false;
      img.classList.add('is-in');
      note.hidden = true;
    } catch {
      if (mine === seq) note.textContent = 'NO SIGNAL';
    }
  }

  function hop(bearing) {
    if (!at) return;
    const next = nextHop(cameras(), at, {
      bearing,
      // A direction may lead back; NEXT and AUTO go somewhere new.
      skip: new Set(bearing === null ? seen : [at.id]),
    });
    if (next) {
      if (bearing !== null && patrol) setPatrol(false);
      show(next);
      return;
    }
    if (patrol) setPatrol(false);
    notify({
      title: bearing === null ? 'NO MORE CAMERAS' : 'NO CAMERA THAT WAY',
      body: bearing === null ? 'You have seen every camera round here.' : '',
      key: 'hop',
      level: 'low',
      timeoutMs: 2500,
    });
  }

  /** Open on the camera nearest you or the middle of the view. */
  async function open() {
    const from = deps.centre();
    if (!from) {
      notify({ title: 'NO GROUND IN VIEW', body: 'Point the view at a city first.' });
      return;
    }
    const mine = (seq += 1);
    dropStill();
    el.hidden = false;
    deps.onOpen?.();
    title.textContent = 'CAMERA HOP';
    detail.textContent = '';
    dist.textContent = '';
    note.textContent = 'LOOKING FOR CAMERAS...';
    note.hidden = false;
    await deps.ensure();
    const until = Date.now() + WAIT_MS;
    let first = null;
    while (mine === seq && !(first = nextHop(cameras(), from)) && Date.now() < until)
      await new Promise((r) => setTimeout(r, 300));
    if (mine !== seq) return;
    if (first) show(first);
    else note.textContent = 'NO PUBLIC CAMERAS ROUND HERE';
  }

  const menu = section(
    'CAMERA HOP',
    h(
      'div.ct-seg',
      {},
      h(
        'button.ct-btn',
        {
          type: 'button',
          title:
            'Look through the nearest traffic camera, then jump from one to the next (J)',
          onclick: open,
        },
        'START',
      ),
    ),
    h(
      'div.ct-section__note',
      {},
      'Published stills of public traffic cameras, from one to the next.',
    ),
  );
  return {
    el,
    menu,
    open,
    close,
    toggle: () => (el.hidden ? open() : close()),
    get at() {
      return at;
    },
  };
}
