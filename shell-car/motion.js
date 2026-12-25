// The vehicle's motion on the car map, between fixes: pure (no Cesium, no
// DOM), unit tested in motion.test.js.
//
// The position arrives about once a second, a little late and a few metres
// off. Drawn as it comes, the arrow steps; dead-reckoned from each new fix
// alone, it jumps (forwards or back) whenever the fix disagrees with the guess.
// So the vehicle shown is a state of its own: every frame it advances at the
// vehicle's speed along its heading (or along the route while one is
// driven), and is pulled toward where the newest fix says it should be by now.
// A disagreement closes over about half a second and never drives the arrow
// backwards; only a real discrepancy (a first fix, a tunnel, a ferry) moves it
// at once.
//
// Angles in degrees clockwise from north, metres, seconds; times in ms on the
// caller's clock (performance.now()).

import { angleDelta, bearingDeg, clamp, distanceM, wrap360 } from './model.js';
import { bearingAlong, pointAlong } from './nav.js';

const M_PER_DEG = 111_195;
/** How quickly a disagreement with the newest fix closes. */
const POSITION_TAU_S = 0.55;
/** How quickly the shown heading turns to the vehicle's. */
const HEADING_TAU_S = 0.3;
/** ...and never faster than this, or a sharp corner whips the map round. */
const MAX_SWING_DEG_S = 130;
/** Further off than this, the arrow goes there at once. */
const SNAP_M = 120;
/** Coast this long without a fix: on the open map, and along a route (a tunnel). */
export const COAST_S = 3;
export const COAST_ROUTE_S = 20;
/** Speed changes seen between fixes carry on for a moment, within reason. */
const MAX_ACCEL = 4;
const ACCEL_S = 1;
/** A turn seen between fixes carries on for a moment, within reason. */
const MAX_TURN_DEG_S = 45;
const TURN_S = 0.5;
/** The GPS course is this far off now and then on a straight road. */
const NOISE_DEG = 7;
/** Farther than this off the route, the arrow leaves it (off-route, a parallel road). */
const ROUTE_HOLD_M = 35;
/** Standing, the arrow may creep back only when it overshot by more than this. */
const OVERSHOOT_M = 10;
const CREEP_MPS = 2;

const rad = (d) => (d * Math.PI) / 180;

/** Metres [east, north] from a to b, on the flat ground round a. */
function offset(a, b) {
  const k = Math.cos(rad(a.lat)) * M_PER_DEG;
  return [angleDelta(a.lon, b.lon) * k, (b.lat - a.lat) * M_PER_DEG];
}
function moved(p, east, north) {
  const k = Math.max(1e-6, Math.cos(rad(p.lat))) * M_PER_DEG;
  return {
    lat: p.lat + north / M_PER_DEG,
    lon: wrap360(p.lon + east / k + 180) - 180,
  };
}

/**
 * @returns {{
 *   fix: (f: { lat: number, lon: number, heading: number|null, speed: number|null, t: number }) => void,
 *   route: (ix: object|null, along?: number|null, t?: number, off?: number) => void,
 *   at: (now: number) => { lat: number, lon: number, heading: number, speed: number,
 *     along: number|null }|null,
 *   moving: (now: number) => boolean, turnRate: number, reset: () => void }}
 */
export function createMotion() {
  let fix = null; // the newest fix, with accel (m/s2) and turn (deg/s) since the last
  let shown = null; // { lat, lon, heading, along|null }
  let shownAt = 0;
  let road = null; // { ix, along, t } while a route is driven
  let turnRate = 0; // deg/s of the shown heading, for the frame pace

  /** The speed carried forward `age` seconds after the fix, fading out past `coast`. */
  function speedAfter(age, coast) {
    const v = Math.max(0, fix.speed + fix.accel * clamp(age, 0, ACCEL_S));
    if (age <= coast) return v;
    return Math.max(0, v * (1 - (age - coast)));
  }
  /** Metres covered in `age` seconds after the fix. */
  function carried(age, coast) {
    const a = Math.max(0, age);
    // Speed changes for ACCEL_S, holds until the coast ends, fades within 1 s.
    const t1 = Math.min(a, ACCEL_S);
    const stopT = fix.accel < 0 ? -fix.speed / fix.accel : Infinity;
    const t1s = Math.min(t1, stopT);
    let d = fix.speed * t1s + 0.5 * fix.accel * t1s * t1s;
    if (a > ACCEL_S) {
      const v = speedAfter(ACCEL_S, coast);
      d += v * (Math.min(a, coast) - ACCEL_S);
      if (a > coast) {
        const f = Math.min(1, a - coast);
        d += v * (f - (f * f) / 2);
      }
    }
    return d;
  }

  function headingAfter(age) {
    return wrap360(fix.heading + fix.turn * clamp(age, 0, TURN_S));
  }

  /** Where the newest fix puts the vehicle now: { lat, lon, heading, speed, along }. */
  function target(now) {
    if (road) {
      const age = (now - road.t) / 1000;
      const along = clamp(road.along + carried(age, COAST_ROUTE_S), 0, road.ix.total);
      const p = pointAlong(road.ix, along);
      return {
        lat: p.lat,
        lon: p.lon,
        heading: bearingAlong(road.ix, along, 18) ?? fix.heading,
        speed: along >= road.ix.total ? 0 : speedAfter(age, COAST_ROUTE_S),
        along,
      };
    }
    const age = (now - fix.t) / 1000;
    const d = carried(age, COAST_S);
    // Along the middle of the arc the turn draws, not its first direction.
    const h = rad(fix.heading + (fix.turn * clamp(age, 0, TURN_S)) / 2);
    const p = d > 0.05 ? moved(fix, Math.sin(h) * d, Math.cos(h) * d) : fix;
    return {
      lat: p.lat,
      lon: p.lon,
      heading: headingAfter(age),
      speed: speedAfter(age, COAST_S),
      along: null,
    };
  }

  function jump(to, now) {
    shown = { lat: to.lat, lon: to.lon, heading: to.heading, along: to.along };
    shownAt = now;
    turnRate = 0;
  }

  return {
    fix(f) {
      const speed = Number.isFinite(f.speed) ? Math.max(0, f.speed) : 0;
      let heading = Number.isFinite(f.heading) ? f.heading : (fix?.heading ?? 0);
      const dt = fix ? (f.t - fix.t) / 1000 : 0;
      let accel = 0;
      let turn = 0;
      if (dt > 0.2 && dt < 3) {
        accel = clamp((speed - fix.speed) / dt, -MAX_ACCEL, MAX_ACCEL);
        const by = angleDelta(fix.heading, heading);
        // A few degrees are the GPS course's own noise, not a turn: followed
        // to the letter, the whole map would sway on a straight road.
        if (Math.abs(by) < NOISE_DEG) heading = wrap360(fix.heading + by * 0.3);
        else if (speed > 2) turn = clamp(by / dt, -MAX_TURN_DEG_S, MAX_TURN_DEG_S);
      }
      fix = { lat: f.lat, lon: f.lon, heading, speed, t: f.t, accel, turn };
    },

    /**
     * The route being driven (nav.js indexRoute) and how far along it the fix
     * at time `t` is, `off` metres from it; null: the open map.
     */
    route(ix, along = null, t = 0, off = 0) {
      if (!ix || !Number.isFinite(along) || off > ROUTE_HOLD_M) road = null;
      else road = { ix, along, t };
      if (shown && (!road || (shown.ix && shown.ix !== road.ix))) shown.along = null;
      if (shown) shown.ix = road?.ix ?? null;
    },

    /** Advance to `now` and return the vehicle as shown; null before any fix. */
    at(now) {
      if (!fix) return null;
      const to = target(now);
      if (!shown) {
        jump(to, now);
        shown.ix = road?.ix ?? null;
        return { ...to };
      }
      const dt = clamp((now - shownAt) / 1000, 0, 1);
      const gap = distanceM(shown.lat, shown.lon, to.lat, to.lon);
      if (gap > SNAP_M || now - shownAt > 5000) {
        jump(to, now);
        shown.ix = road?.ix ?? null;
        return { ...to };
      }
      shownAt = now;
      if (dt > 0) {
        const k = 1 - Math.exp(-dt / POSITION_TAU_S);
        const back = to.speed < 0.5 && gap > OVERSHOOT_M ? -CREEP_MPS * dt : 0;
        if (road && shown.along !== null) {
          // On the route: the arrow stays on the line, corners and all.
          const step = to.speed * dt + (to.along - shown.along - to.speed * dt) * k;
          shown.along = clamp(shown.along + Math.max(back, step), 0, road.ix.total);
          const p = pointAlong(road.ix, shown.along);
          shown.lat = p.lat;
          shown.lon = p.lon;
        } else {
          const h = rad(shown.heading);
          const ahead = [Math.sin(h), Math.cos(h)];
          const [ex, ey] = offset(shown, to);
          let sx = ahead[0] * to.speed * dt;
          let sy = ahead[1] * to.speed * dt;
          sx += (ex - sx) * k;
          sy += (ey - sy) * k;
          const along = sx * ahead[0] + sy * ahead[1];
          if (along < back) {
            sx += ahead[0] * (back - along);
            sy += ahead[1] * (back - along);
          }
          const p = moved(shown, sx, sy);
          shown.lat = p.lat;
          shown.lon = p.lon;
          // Close enough to the line: from here on along it.
          if (road && distanceM(p.lat, p.lon, to.lat, to.lon) < 3) shown.along = to.along;
        }
        const by = angleDelta(shown.heading, to.heading);
        const swing = MAX_SWING_DEG_S * dt;
        const turned = clamp(by * (1 - Math.exp(-dt / HEADING_TAU_S)), -swing, swing);
        shown.heading = wrap360(shown.heading + turned);
        turnRate = turned / dt;
      }
      return {
        lat: shown.lat,
        lon: shown.lon,
        heading: shown.heading,
        speed: to.speed,
        along: road ? (shown.along ?? to.along) : null,
      };
    },

    /** Whether the shown vehicle will still move without another fix. */
    moving(now) {
      if (!fix || !shown) return Boolean(fix);
      const to = target(now);
      return (
        to.speed > 0.3 ||
        Math.abs(angleDelta(shown.heading, to.heading)) > 0.1 ||
        // An overshoot under OVERSHOOT_M is left where it is once standing.
        (distanceM(shown.lat, shown.lon, to.lat, to.lon) > 0.3 && !settledShort(to))
      );
    },

    /** Degrees a second the shown heading turns right now. */
    get turnRate() {
      return turnRate;
    },

    reset() {
      shown = null;
    },
  };

  // Standing, a little past the target along the heading: the arrow holds.
  function settledShort(to) {
    const gap = distanceM(shown.lat, shown.lon, to.lat, to.lon);
    if (gap > OVERSHOOT_M) return false;
    const b = bearingDeg(shown.lat, shown.lon, to.lat, to.lon);
    return Math.abs(angleDelta(shown.heading, b)) > 80;
  }
}
