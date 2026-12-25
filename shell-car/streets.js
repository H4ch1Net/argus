import * as Cesium from 'cesium';
import { chooseNames, rankOf, roadAt, uprightAngle } from './roads.js';
import { tileOf, tilesAround } from '../core/search/roadTiles.js';

// Street names on the car map, drawn on the screen: always upright, whichever
// way the map is turned, along their road, never over the vehicle or the
// readouts. The names come from the basemap's own tiles (already fetched and
// decoded in its worker). Which ones show is chosen again a few times a
// second; each frame only moves the chosen few, on a canvas over the map.

const CHOOSE_MS = 300;
const TILES_MS = 1000;
const FONT_PX = 13;
const FONT = `600 ${FONT_PX}px 'JetBrainsMono Nerd Font', 'JetBrains Mono', ui-monospace, monospace`;
const INK = { big: '#f2f2f2', small: '#bdbdbd', keyline: '#0b0b0b' };
// Further from the vehicle than this many camera distances, a name is on the
// horizon: too flat to read.
const REACH = 2.2;

/**
 * @param {import('cesium').Viewer} viewer
 * @param {{ basemap: () => { streets?: (x: number, y: number) => Promise<object[]> }|null,
 *   car: () => { lat: number, lon: number, heading: number, accuracy?: number }|null,
 *   range: () => number, clear: () => number[][],
 *   onRoad: (name: string|null) => void }} opts
 *   car: the vehicle (else the middle of the view is used); clear: boxes to
 *   keep free (CSS px); onRoad: the road being driven, when it changes.
 */
export function createStreetNames(viewer, { basemap, car, range, clear, onRoad }) {
  const { scene } = viewer;
  const canvas = document.createElement('canvas');
  canvas.className = 'car-streets';
  canvas.setAttribute('aria-hidden', 'true');
  viewer.container.appendChild(canvas);
  const g = canvas.getContext('2d');
  let w = 0;
  let h = 0;
  let dpr = 1;
  let on = true;
  let drawn = false; // something is on the canvas

  const tiles = new Map(); // 'x/y' -> pieces (or null while loading)
  let home = null; // the tile the vehicle is in
  let pieces = [];
  const widths = new Map(); // text -> px
  let chosen = [];
  let chosenAt = 0;
  let tilesAt = -Infinity;
  let road = null;

  function resize() {
    const r = viewer.container.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    w = r.width;
    h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    chosenAt = 0;
  }
  const ro = new ResizeObserver(resize);
  ro.observe(viewer.container);
  resize();

  const win = new Cesium.Cartesian2();
  function project(world) {
    const p = Cesium.SceneTransforms.worldToWindowCoordinates(scene, world, win);
    return p ? [p.x, p.y] : null;
  }
  const world = (p) => Cesium.Cartesian3.fromDegrees(p[1], p[0], 0);

  /** Load the 3 x 3 tiles round the vehicle, drop the ones left behind. */
  function loadTiles(at) {
    const source = basemap();
    if (!source?.streets) return;
    const c = tileOf(at.lat, at.lon);
    const key = `${c.x}/${c.y}`;
    if (key === home) return;
    home = key;
    const want = tilesAround(c.x, c.y, 1);
    const keep = new Set(want.map((t) => `${t.x}/${t.y}`));
    for (const k of tiles.keys()) if (!keep.has(k)) tiles.delete(k);
    collect();
    for (const t of want) {
      const k = `${t.x}/${t.y}`;
      if (tiles.has(k)) continue;
      tiles.set(k, null);
      source.streets(t.x, t.y).then(
        (list) => {
          if (!tiles.has(k)) return;
          for (const p of list) {
            p.key = `${p.text}|${p.a[0].toFixed(5)},${p.a[1].toFixed(5)}`;
            p.wa = world(p.a);
            p.wb = world(p.b);
            p.mid = Cesium.Cartesian3.midpoint(p.wa, p.wb, new Cesium.Cartesian3());
          }
          tiles.set(k, list);
          collect();
          scene.requestRender();
        },
        () => {
          tiles.delete(k);
          home = null; // asked again with the next look
        },
      );
    }
  }
  function collect() {
    pieces = [...tiles.values()].filter(Boolean).flat();
    chosenAt = 0;
  }

  const widthOf = (text) => {
    let v = widths.get(text);
    if (v === undefined) {
      g.font = FONT;
      v = g.measureText(text).width;
      if (widths.size > 2000) widths.clear();
      widths.set(text, v);
    }
    return v;
  };

  // Where a piece lies on screen: its middle, direction and length in px.
  function place(p) {
    const a = project(p.wa);
    if (!a) return null;
    const ax = a[0];
    const ay = a[1];
    const b = project(p.wb);
    if (!b) return null;
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    return {
      x: ax + dx / 2,
      y: ay + dy / 2,
      len: Math.hypot(dx, dy),
      angle: uprightAngle(Math.atan2(dy, dx)),
    };
  }

  function choose() {
    const eye = scene.camera.positionWC;
    const reach = range() * REACH;
    const kept = new Set(chosen.map((c) => c.key));
    const cands = [];
    for (const p of pieces) {
      const away = Cesium.Cartesian3.distance(eye, p.mid);
      if (away > reach) continue;
      const s = place(p);
      if (!s || s.x < 0 || s.y < 0 || s.x > w || s.y > h) continue;
      const tw = widthOf(p.text);
      // The road has to be long enough on screen to carry its name; one
      // already shown may shrink a little before it goes.
      const known = kept.has(p.key);
      if (!p.shield && s.len < tw * (known ? 0.55 : 0.75)) continue;
      cands.push({
        key: p.key,
        text: p.text,
        piece: p,
        rank: rankOf(p.cls),
        x: s.x,
        y: s.y,
        angle: p.shield ? 0 : s.angle,
        w: p.shield ? tw + 10 : tw,
        near: Math.min(1, Math.hypot(s.x - w / 2, s.y - h / 2) / (w / 2)),
        kept: known,
      });
    }
    chosen = chooseNames(cands, { h: FONT_PX + 4, clear: clear() });
  }

  function draw() {
    if (!on || !pieces.length) {
      if (drawn) g.clearRect(0, 0, canvas.width, canvas.height);
      drawn = false;
      return;
    }
    const now = performance.now();
    if (now - chosenAt > CHOOSE_MS) {
      chosenAt = now;
      choose();
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    drawn = true;
    g.font = FONT;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    for (const c of chosen) {
      const s = place(c.piece);
      if (!s) continue;
      const big = c.rank >= 3;
      g.setTransform(dpr, 0, 0, dpr, s.x * dpr, s.y * dpr);
      if (c.piece.shield) {
        g.fillStyle = INK.keyline;
        g.fillRect(-c.w / 2, -10, c.w, 20);
        g.strokeStyle = INK.small;
        g.lineWidth = 1;
        g.strokeRect(-c.w / 2 + 0.5, -9.5, c.w - 1, 19);
      } else {
        g.rotate(s.angle);
        g.strokeStyle = INK.keyline;
        g.lineWidth = 4;
        g.strokeText(c.text, 0, 0);
      }
      g.fillStyle = big ? INK.big : INK.small;
      g.fillText(c.text, 0, 0);
    }
  }
  const remove = scene.postRender.addEventListener(draw);

  /** Follow the vehicle: its tiles and the road it is on (on every fix). */
  function update() {
    const now = performance.now();
    if (now - tilesAt < TILES_MS * 0.8) return;
    tilesAt = now;
    const at = car();
    if (!at) return;
    loadTiles(at);
    const next = roadAt(pieces, at, road);
    if (next === road) return;
    road = next;
    onRoad(road);
  }

  return {
    update,
    setOn(v) {
      on = Boolean(v);
      scene.requestRender();
    },
    get on() {
      return on;
    },
    road: () => road,
    /** The names on screen (diagnostics). */
    shown: () => chosen.map((c) => c.text),
    destroy() {
      remove();
      ro.disconnect();
      canvas.remove();
    },
  };
}
