import * as Cesium from 'cesium';
import { INK } from '../ui/palette.js';

// The SCAN pulse: a ring that runs out from the scanned point over the ground,
// and a tag on each thing it passes. Its own canvas over the globe, drawn only
// while a scan shows (about eight seconds), so it costs nothing in between
// and never makes the globe itself draw another frame.

const SWEEP_MS = 1500;
const HOLD_MS = 6500; // tags stay this long after the sweep
const FADE_MS = 700;
const TAGS = 16;
const SEGMENTS = 72;
const FONT = `600 11px 'JetBrainsMono Nerd Font', 'JetBrains Mono', ui-monospace, monospace`;

const ease = (k) => 1 - (1 - k) ** 2;

/**
 * @param {import('cesium').Viewer} viewer
 * @param {{ insets?: () => object|null, avoid?: () => DOMRect|null }} [opts]
 *   avoid: a panel no tag goes under
 */
export function createScanPulse(
  viewer,
  { insets = () => null, avoid = () => null } = {},
) {
  const { scene } = viewer;
  const canvas = document.createElement('canvas');
  canvas.className = 'argus-streets'; // the same place: over the map, under the HUD
  canvas.setAttribute('aria-hidden', 'true');
  canvas.hidden = true;
  viewer.container.appendChild(canvas);
  const g = canvas.getContext('2d');
  const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  const win = new Cesium.Cartesian2();
  let run = null;
  let raf = 0;

  const project = (world) => {
    const p = Cesium.SceneTransforms.worldToWindowCoordinates(scene, world, win);
    return p ? [p.x, p.y] : null;
  };
  const groundAt = (lat, lon) => {
    const hgt = scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat));
    return hgt > -500 && hgt < 9000 ? hgt : 0;
  };

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    run = null;
    canvas.hidden = true;
  }

  function ring(radiusM, alpha, width) {
    const { lat, lon, height } = run;
    const cos = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    g.beginPath();
    let pen = false;
    for (let i = 0; i <= SEGMENTS; i += 1) {
      const a = (i / SEGMENTS) * Math.PI * 2;
      const p = project(
        Cesium.Cartesian3.fromDegrees(
          lon + (Math.sin(a) * radiusM) / (111_195 * cos),
          Math.max(-89.9, Math.min(89.9, lat + (Math.cos(a) * radiusM) / 111_195)),
          height,
        ),
      );
      if (!p) pen = false;
      else if (pen) g.lineTo(p[0], p[1]);
      else {
        g.moveTo(p[0], p[1]);
        pen = true;
      }
    }
    g.globalAlpha = alpha;
    g.strokeStyle = INK.success;
    g.lineWidth = width;
    g.stroke();
  }

  function draw(now) {
    if (!run) return;
    if (viewer.isDestroyed()) return stop();
    const w = viewer.container.clientWidth;
    const h = viewer.container.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const t = now - run.t0;
    const sweep = still?.matches ? 1 : Math.min(1, t / SWEEP_MS);
    if (t > SWEEP_MS + HOLD_MS) return stop();
    const fade = Math.min(1, (SWEEP_MS + HOLD_MS - t) / FADE_MS);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const reach = run.radiusM * ease(sweep);
    if (sweep < 1) {
      ring(reach, 0.95, 2);
      ring(reach * 0.93, 0.4, 1);
      ring(reach * 0.84, 0.18, 1);
    }
    ring(run.radiusM, 0.35 * fade, 1);

    // Tags, the nearest first, each where no other one already is.
    g.font = FONT;
    g.textBaseline = 'middle';
    const box = insets() ?? { top: 0, right: 0, bottom: 0, left: 0 };
    const panel = avoid();
    const taken = panel?.width
      ? [[panel.left, panel.top, panel.right, panel.bottom]]
      : [];
    for (const tag of run.tags) {
      if (tag.distM > reach || taken.length >= TAGS) continue;
      const p = project(tag.world);
      if (!p) continue;
      const [x, y] = p;
      const text = tag.text;
      const bw = g.measureText(text).width + 12;
      const r = [x - 9, y - 27, x + 9 + bw, y + 10];
      if (
        r[0] < box.left ||
        r[1] < box.top ||
        r[2] > w - box.right ||
        r[3] > h - box.bottom ||
        taken.some((o) => r[0] < o[2] && r[2] > o[0] && r[1] < o[3] && r[3] > o[1])
      )
        continue;
      taken.push(r);
      tag.seen ??= now;
      const k = still?.matches ? 1 : Math.min(1, (now - tag.seen) / 260);
      g.globalAlpha = fade;
      g.strokeStyle = tag.fresh ? INK.success : INK.gray;
      g.lineWidth = 1.5;
      const s = 7 + (1 - k) * 9; // the brackets close on it
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ]) {
        g.beginPath();
        g.moveTo(x + sx * s, y + sy * (s - 4));
        g.lineTo(x + sx * s, y + sy * s);
        g.lineTo(x + sx * (s - 4), y + sy * s);
        g.stroke();
      }
      const shown = text.slice(0, Math.ceil(text.length * k));
      g.fillStyle = 'rgba(14, 14, 14, 0.86)';
      g.fillRect(x + 10, y - 26, bw * k, 17);
      g.fillStyle = INK.white;
      g.fillText(shown, x + 16, y - 17);
    }
    g.globalAlpha = 1;
    raf = requestAnimationFrame(draw);
  }

  return {
    sweepMs: SWEEP_MS,
    /** @param {{ lat: number, lon: number, radiusM: number }} at */
    start({ lat, lon, radiusM }) {
      stop();
      run = {
        t0: performance.now(),
        lat,
        lon,
        radiusM,
        height: groundAt(lat, lon),
        tags: [],
      };
      canvas.hidden = false;
      raf = requestAnimationFrame(draw);
    },
    /** What the pulse finds: [{ lat, lon, alt?, distM, text, fresh? }], nearest first. */
    tag(list) {
      if (!run) return;
      run.tags = list.slice(0, 80).map((t) => ({
        ...t,
        world: Cesium.Cartesian3.fromDegrees(
          t.lon,
          t.lat,
          t.alt > 0 ? t.alt : groundAt(t.lat, t.lon),
        ),
      }));
    },
    /** Milliseconds since the pulse began, or Infinity when none shows. */
    get age() {
      return run ? performance.now() - run.t0 : Infinity;
    },
    stop,
    destroy() {
      stop();
      canvas.remove();
    },
  };
}
