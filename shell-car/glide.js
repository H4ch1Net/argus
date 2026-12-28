// How the car map moves under a finger, pure (tested in glide.test.js).
//
// Android Auto sends a drag as steps, about thirty a second and unevenly: two
// at once, then a gap. Applied as they come, the map stands still in half the
// frames and jumps in the others. So each step is paid out evenly over the
// time the next one is expected in, one share per frame, and lifting the
// finger leaves the map rolling to a stop instead of stopping dead. All it
// costs is about one step of delay.

const GAP_MS = 33; // between steps, until the real pace is known
const GAP_MIN = 12;
const GAP_MAX = 80;
const SPREAD = 1.35; // paid out over this many gaps: a late step is no hole
const ROLL_TAU_S = 0.34; // how fast a rolling map slows
const ROLL_MIN = 14; // px/s: stopped
const ROLL_MAX = 3500;
const LIFT_MIN = 180; // px/s: a slower drag that ends just ends
const RECENT_MS = 110; // the finger's speed is taken over this long

export function createGlide() {
  let gap = GAP_MS; // the pace of the steps, smoothed
  let at = -Infinity; // when the last step came
  let x = 0; // still to pay out
  let y = 0;
  let zoom = 0; // the same for a pinch, as ln(factor)
  let until = 0; // when it should all be paid
  let last = null; // the last frame
  let vx = 0; // rolling, px/s
  let vy = 0;
  let rolling = false;
  let down = false; // a finger is dragging, as far as is known
  let steps = [];

  const pace = (t) => {
    const d = t - at;
    if (d > 2 && d < 200) gap += (Math.max(GAP_MIN, Math.min(GAP_MAX, d)) - gap) * 0.2;
    at = t;
    until = t + gap * SPREAD;
    rolling = false;
    down = true;
  };

  /** The finger's speed just before now, px/s. */
  const speed = () => {
    const from = at - RECENT_MS;
    const recent = steps.filter((s) => s.t > from);
    if (recent.length < 2) return [0, 0];
    // The first step's distance was covered before it: only the time counts.
    const span = (at - recent[0].t) / 1000;
    if (span < 0.015) return [0, 0];
    const sum = recent.slice(1).reduce((a, s) => [a[0] + s.dx, a[1] + s.dy], [0, 0]);
    return [sum[0] / span, sum[1] / span];
  };

  function roll(nx, ny) {
    const v = Math.hypot(nx, ny);
    down = false;
    if (!(v > ROLL_MIN)) return;
    const k = Math.min(1, ROLL_MAX / v);
    vx = nx * k;
    vy = ny * k;
    rolling = true;
  }

  return {
    /** A step of a drag, px. */
    drag(dx, dy, t) {
      pace(t);
      x += dx;
      y += dy;
      steps.push({ t, dx, dy });
      if (steps.length > 12) steps.shift();
    },
    /** A step of a pinch. */
    pinch(factor, t) {
      pace(t);
      zoom += Math.log(factor);
      steps = [];
    },
    /** The finger left the screen at this speed, px/s (what the host says). */
    fling(nx, ny) {
      roll(nx, ny);
      steps = [];
    },
    /** Whatever is moving stops here. */
    stop() {
      x = y = zoom = vx = vy = 0;
      rolling = down = false;
      steps = [];
      last = null;
    },
    get active() {
      return rolling || down || x !== 0 || y !== 0 || zoom !== 0;
    },
    /** This frame's share: { dx, dy, zoom } (zoom a factor). */
    step(t) {
      const dt = last === null ? 16 : Math.max(0, Math.min(100, t - last));
      last = t;
      const left = until - t + dt; // from the last frame to when it is due
      const share = left <= dt || left <= 0 ? 1 : dt / left;
      const out = { dx: x * share, dy: y * share, zoom: Math.exp(zoom * share) };
      if (share === 1) x = y = zoom = 0;
      else {
        x -= out.dx;
        y -= out.dy;
        zoom -= zoom * share;
      }
      // No step for a good while: the finger is up. Not every car says so
      // with a fling, so a quick drag that just ends rolls on by itself.
      if (down && t - at > Math.max(70, gap * 2.2)) {
        const [sx, sy] = speed();
        down = false;
        steps = [];
        if (Math.hypot(sx, sy) > LIFT_MIN) roll(sx, sy);
      }
      if (rolling) {
        const s = dt / 1000;
        const k = Math.exp(-s / ROLL_TAU_S);
        out.dx += vx * ROLL_TAU_S * (1 - k);
        out.dy += vy * ROLL_TAU_S * (1 - k);
        vx *= k;
        vy *= k;
        if (Math.hypot(vx, vy) < ROLL_MIN) rolling = false;
      }
      if (!rolling && !down && !x && !y && !zoom) last = null;
      return out;
    },
  };
}
