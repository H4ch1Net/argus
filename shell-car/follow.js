import * as Cesium from 'cesium';
import {
  VIEW_MODES,
  aimFor,
  angleDelta,
  clamp,
  createPace,
  ease,
  followRange,
  frameFps,
  lerp,
  metresPerPixel,
  viewModeOf,
  wrap360,
} from './model.js';

// The follow camera of the car map: the view round the vehicle as motion.js
// shows it, the zoom by speed and by the next turn, and the short moves
// between free look, RECENTER and the camera modes.
//
// It runs from Cesium's preUpdate, so the camera moves in the very frame that
// draws it (from a timer or a requestAnimationFrame of its own it would be a
// frame late), and it draws only frames that show a difference: 60 a second
// through turns and zooms, 30 on a straight road, none when standing.

const BUTTON_TAU_S = 0.13; // the driver's zoom buttons: there in under half a second
const SPEED_TAU_S = 2.2; // the zoom by speed: slow, or every gear change pumps the map
const TURN_TAU_S = 0.7; // closer before a maneuver
const RETURN_MS = 650; // back from free look, or RECENTER
const MODE_MS = 450; // AUTO, 2D, NORTH
const CUT_M = 150_000; // further away than this: cut to the vehicle, no flight

/**
 * @param {import('cesium').Viewer} viewer
 * @param {{ motion: ReturnType<import('./motion.js').createMotion>,
 *   anchor: (headingUp: boolean) => { x: number, y: number },
 *   turnZoom?: () => number }} opts
 *   anchor: where on the screen the vehicle sits (CSS px); turnZoom: a factor
 *   on the range while a route is driven.
 */
export function createFollowView(viewer, { motion, anchor, turnZoom = () => 1 }) {
  const { scene } = viewer;
  const cam = viewer.camera;
  const canvas = scene.canvas;
  const pace = createPace();
  const hpr = new Cesium.HeadingPitchRange();
  const centre = new Cesium.Cartesian3();
  const win = new Cesium.Cartesian2();
  const hit = new Cesium.Cartesian3();
  const hitCarto = new Cesium.Cartographic();

  let on = true;
  let mode = 'auto';
  let scale = 1; // the driver's zoom, and as shown on its way there
  let shownScale = 1;
  let shownTurn = 1;
  let zoomSpeed = null; // the speed the zoom goes by, smoothed
  let from = null; // { pose, t0, ms }: moving here from another view
  let last = null; // the pose applied last
  let lastAt = 0;
  let wantFps = 60;
  let awake = true; // something may have changed since the view came to rest

  function apply(p) {
    // Height zero, not globe.getHeight: the car's globe is flat, and until the
    // fine tiles are in, getHeight answers from a coarse one whose triangles
    // cut tens of kilometres under the surface.
    Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 0, Cesium.Ellipsoid.WGS84, centre);
    hpr.heading = Cesium.Math.toRadians(p.heading);
    hpr.pitch = Cesium.Math.toRadians(p.pitch);
    hpr.range = p.range;
    cam.lookAt(centre, hpr);
    cam.lookAtTransform(Cesium.Matrix4.IDENTITY);
    scene.requestRender();
  }

  /** The view on screen now as a pose about the ground in its middle; null over the sky. */
  function poseNow() {
    win.x = canvas.clientWidth / 2;
    win.y = canvas.clientHeight / 2;
    if (!cam.pickEllipsoid(win, scene.globe.ellipsoid, hit)) return null;
    const c = Cesium.Cartographic.fromCartesian(hit, scene.globe.ellipsoid, hitCarto);
    if (!c) return null;
    return {
      lat: Cesium.Math.toDegrees(c.latitude),
      lon: Cesium.Math.toDegrees(c.longitude),
      heading: Cesium.Math.toDegrees(cam.heading),
      pitch: Cesium.Math.toDegrees(cam.pitch),
      range: Cesium.Cartesian3.distance(cam.positionWC, hit),
    };
  }

  function moveFrom(pose, ms) {
    from = pose ? { pose, t0: performance.now(), ms } : null;
    awake = true;
  }

  // The camera pose that puts the vehicle at the anchor.
  function poseFor(car, now, dt) {
    const m = VIEW_MODES[mode];
    zoomSpeed =
      zoomSpeed === null ? car.speed : ease(zoomSpeed, car.speed, dt, SPEED_TAU_S);
    shownScale = Math.exp(ease(Math.log(shownScale), Math.log(scale), dt, BUTTON_TAU_S));
    shownTurn = ease(shownTurn, turnZoom(), dt, TURN_TAU_S);
    const pose = {
      heading: m.headingUp ? car.heading : 0,
      pitch: m.pitch,
      range: followRange(zoomSpeed, shownScale * shownTurn),
    };
    if (from) {
      const k = clamp((now - from.t0) / from.ms, 0, 1);
      const e = k * k * (3 - 2 * k);
      const f = from.pose;
      pose.heading = wrap360(f.heading + angleDelta(f.heading, pose.heading) * e);
      pose.pitch = lerp(f.pitch, pose.pitch, e);
      pose.range = Math.exp(lerp(Math.log(f.range), Math.log(pose.range), e));
      const at = aim(car, pose, m) ?? car;
      pose.lat = lerp(f.lat, at.lat, e);
      pose.lon = wrap360(f.lon + angleDelta(f.lon, at.lon) * e + 180) - 180;
      if (k >= 1) from = null;
    } else {
      const at = aim(car, pose, m) ?? car;
      pose.lat = at.lat;
      pose.lon = at.lon;
    }
    return pose;
  }

  function aim(car, pose, m) {
    const a = anchor(m.headingUp);
    return aimFor(car, {
      heading: pose.heading,
      pitch: pose.pitch,
      range: pose.range,
      fov: cam.frustum?.fov,
      width: canvas.clientWidth,
      height: canvas.clientHeight,
      x: a.x,
      y: a.y,
    });
  }

  const resting = () =>
    !from &&
    Math.abs(shownScale / scale - 1) < 0.002 &&
    Math.abs(shownTurn - turnZoom()) < 0.004 &&
    zoomSpeed !== null &&
    Math.abs(zoomSpeed) < 0.1;

  function step() {
    if (!on || !awake) return;
    const now = performance.now();
    // 4 ms early is this frame, not the next: display frames never land on
    // the interval to the millisecond.
    if (last && now - lastAt < 1000 / pace.limit(wantFps) - 4) return;
    const car = motion.at(now);
    if (!car) return;
    const since = now - lastAt;
    const dt = last ? clamp(since / 1000, 0, 0.25) : 0;
    const pose = poseFor(car, now, dt);
    if (last) pace.sample(since, wantFps);
    apply(pose);
    const moved = last;
    last = pose;
    lastAt = now;
    if (resting() && !motion.moving(now)) {
      awake = false;
      wantFps = 60;
      return;
    }
    const zooming =
      moved && dt > 0 ? Math.abs(Math.log(pose.range / moved.range)) / dt : 0;
    wantFps = frameFps({
      pxPerS:
        car.speed /
        metresPerPixel(
          pose.range,
          cam.frustum?.fov,
          canvas.clientWidth,
          canvas.clientHeight,
        ),
      turnDegPerS: motion.turnRate,
      zoomPerS: from ? 1 : zooming,
    });
  }
  const remove = scene.preUpdate.addEventListener(step);

  return {
    /** Something changed (a fix, the insets, the route): look again. */
    wake() {
      awake = true;
    },
    get on() {
      return on;
    },
    /** Free look: the camera is the driver's until follow(). */
    release() {
      if (!on) return;
      on = false;
      from = null;
      last = null;
    },
    /** Follow the vehicle again, moving there from the view on screen. */
    follow({ ms = RETURN_MS } = {}) {
      const was = on;
      on = true;
      const car = motion.at(performance.now());
      if (!was || from) {
        const pose = poseNow();
        const far =
          !pose || !car
            ? Infinity
            : Cesium.Cartesian3.distance(
                hit,
                Cesium.Cartesian3.fromDegrees(
                  car.lon,
                  car.lat,
                  0,
                  Cesium.Ellipsoid.WGS84,
                  centre,
                ),
              );
        moveFrom(far < CUT_M ? pose : null, ms);
        shownScale = scale;
        last = null;
      }
      awake = true;
    },
    setMode(next) {
      const m = viewModeOf(next);
      if (m === mode) return;
      mode = m;
      if (on && last) moveFrom({ ...last }, MODE_MS);
      awake = true;
    },
    get mode() {
      return mode;
    },
    /** The driver's zoom: a factor on the range; `now`: at once (a pinch), else eased. */
    zoom(factor, { now = false } = {}) {
      scale = clamp(scale / factor, 0.2, 8);
      if (now) shownScale = scale;
      awake = true;
    },
    resetZoom() {
      scale = 1;
      awake = true;
    },
    get scale() {
      return scale;
    },
    pace,
    /** Frames a second it asks for right now. */
    get fps() {
      return pace.limit(wantFps);
    },
    destroy: () => remove(),
  };
}
