import * as Cesium from 'cesium';
import { bootGlobe } from '../core/index.js';
import { createCameraControls } from '../core/scene/cameraControls.js';
import { h } from '../core/ui/dom.js';
import {
  DEFAULT_SELF_ICON,
  selfIconPreview,
  turnsWithHeading,
} from '../core/ui/selfIcons.js';
import {
  CAR_LAYER_KEYS,
  VIEW_MODES,
  carResolutionScale,
  clamp,
  courseFor,
  formatDistance,
  isParkedJitter,
  layerCode,
  nearestContacts,
  planLayerClicks,
  shouldResumeFollow,
  speedBetween,
  unitsForLocale,
  wrap360,
} from './model.js';
import {
  createNavGate,
  drivingSideFor,
  fasterPayload,
  indexRoute,
  locateOnRoute,
  navPayload,
  navZoom,
  routesPayload,
  searchPayload,
  speedLimit,
} from './nav.js';
import {
  createParkedTracker,
  usesImperialGallon,
  vehicleChip,
  vehicleView,
} from './vehicle.js';
import { createFollowView } from './follow.js';
import { createGlide } from './glide.js';
import { createMotion } from './motion.js';
import { createPerf } from './perf.js';
import { createRouteView } from './routeView.js';
import { createStreetNames } from '../core/scene/streetNames.js';
import { createNavBanner, createVehicleWidget } from './panels.js';
import { createSharedLayers } from '../core/share/session.js';
import { decodeShareHash } from '../core/share/state.js';
import { ICON_SIZES } from '../core/ui/iconPrefs.js';
import { SETTINGS_KEY } from '../core/settings/store.js';
import { limitAt } from '../core/nav/compare.js';
import { answerGeoAction, parseGeoIntent, planGeoIntent } from '../core/nav/geoIntent.js';

/** The layer keys in a share hash ('#v=1&layers=...'), [] without any. */
const hashLayers = (hash) => decodeShareHash(hash)?.layers ?? [];
import '../core/ui/theme.css';
import './shell.css';

// Car shell (Android Auto). The Android app draws this page on the car display
// (android/.../car/CarMapRenderer.kt) and drives it through window.argusCar:
// gestures from the car's screen, the phone's location, and the car's LAYERS
// and camera buttons. The view follows the vehicle as a GPS app does: AUTO
// (tilted, heading up), 2D (flat, heading up) or NORTH (flat, north up), about
// a kilometre of streets across in town and wider with speed, closer before a
// turn; a drag looks round the map and, once the driver lets it be for ten
// seconds on the move, it follows again (RECENTER at once).
//
// Smoothness: fixes come once a second, late and a few metres off. motion.js
// turns them into a vehicle that moves evenly (and along the route while one
// is driven); follow.js moves the camera in the same frame that draws it.
//
// Driver-distraction rules shape the UI: the map, a small speed readout
// (SPEED in the car's LAYERS list hides it), the nearest contacts ahead and
// the tracking boxes; no menus, no text entry, no video. Main still mounts its components;
// the slots this shell has no place for are ignored.
//
// The layers are the phone's (core/share/session.js): the car shows those of
// its car-safe set (model.js CAR_LAYER_KEYS) that the phone left on, and the
// car's LAYERS list changes the same shared set.
//
// It draws on the phone's GPU beside whatever the phone draws, so it renders
// only what shows: up to 60 frames a second through turns, zooms and drags, 30
// on a straight road, none standing still (GPS wander is held). perf.js
// measures what the phone really keeps up and the app keeps it for Settings >
// CAR GPS.
//
// It is also the car's GPS: the Android Auto screens (search, route preview,
// the routing card) ask this page through the same bridge to search, plan and
// follow a route with the navigator (core/nav/navigator.js, handed in by main
// through setNavigator), and the page draws the route, zooms in before each
// turn, and reports progress back about once a second. Parked, a small VEHICLE strip
// shows the car's own data (setCarInfo; off with setVehicleInfo(false)); it
// hides as soon as the car moves.
//
// Also runs in any browser at ?shell=car (navigator.geolocation then drives
// it, and a drag on the globe leaves follow mode), which is how to try it
// without a car; there the page shows its own maneuver banner.

// Moving layers (aircraft) tick this often in the car: enough to see them
// move, a third of the frames a phone spends on them.
const CAR_ANIMATION_FPS = 8;
const FIX_STALE_MS = 5000;
const SEARCH_FIX_MS = 4000; // a search waits this long for a first position
const GEO_FALLBACK_MS = 6000; // no fix pushed by the app: use the WebView's own
const SYNTHETIC_POINTER = 4242;
const MPH_PER_MPS = 2.236936;
const KMH_PER_MPS = 3.6;

/**
 * @param {HTMLElement} root
 * @param {object} [bootOpts]  main's settings; the car keeps its own light profile
 */
export async function mountShell(root, bootOpts = {}) {
  root.classList.add('argus-shell-car');
  const globeEl = h('div.argus-globe');
  const hud = h('div.argus-hud');
  root.append(globeEl, hud);

  // The phone's layers, within the car-safe set. They go into the share hash,
  // which main reads once this shell is mounted, so the first frame already
  // has them; with no phone session yet (a first run) the hash the app put
  // there (the car's last choice) stays.
  let ctl = null;
  let sharedLayers = null;
  try {
    sharedLayers = createSharedLayers({
      storage: window.localStorage,
      scope: CAR_LAYER_KEYS,
      apply: (changes) => ctl?.adoptLayers(changes),
    });
  } catch {
    sharedLayers = null; // storage blocked: the app's hash decides
  }
  const phoneLayers = sharedLayers?.read() ?? null;
  if (phoneLayers) {
    history.replaceState(
      null,
      '',
      `${location.pathname}${location.search}#v=1&layers=${phoneLayers.join(',')}`,
    );
  }
  // What the car means to show: a switch in its LAYERS list starts from this,
  // not from the menu, which lags while main is still switching layers on.
  let intended = new Set(
    phoneLayers ?? hashLayers(location.hash).filter((k) => CAR_LAYER_KEYS.includes(k)),
  );

  // The API exists before the globe does: early calls are kept, latest wins.
  // A search or a plan that arrives first is answered at once with an error
  // (the host retries on the driver's next tap).
  let shellApp = null;
  const early = {};
  window.argusCar = {
    pan: (...a) => ctl?.pan(...a),
    fling: (...a) => ctl?.fling(...a),
    zoom: (...a) => ctl?.zoom(...a),
    tap: (...a) => ctl?.tap(...a),
    recenter: () => ctl?.recenter(),
    setLocation: (...a) => (ctl ? ctl.setLocation(...a) : (early.location = a)),
    setLayers: (keys) => (ctl ? ctl.setLayers(keys) : (early.layers = keys)),
    toggleLayer: (key, on) => {
      if (ctl) return ctl.toggleLayer(key, on);
      early.toggles = [...(early.toggles ?? []), [key, on]];
    },
    setVehicleInfo: (on) => (ctl ? ctl.setVehicleInfo(on) : (early.vehicleInfo = on)),
    setSpeedo: (on) => (ctl ? ctl.setSpeedo(on) : (early.speedo = on)),
    setIconSize: (pct) => (ctl ? ctl.setIconSize(pct) : (early.iconSize = pct)),
    setInsets: (...a) => (ctl ? ctl.setInsets(...a) : (early.insets = a)),
    setView: (mode) => (ctl ? ctl.setView(mode) : (early.view = mode)),
    search: (query, reqId, typing) =>
      ctl
        ? ctl.search(query, reqId, typing)
        : notReady('searchResults', String(reqId ?? '')),
    preview: (place, opts) => (ctl ? ctl.preview(place, opts) : notReady('routes', opts)),
    replan: (opts) => (ctl ? ctl.replan(opts) : notReady('routes', opts)),
    selectRoute: (id) => ctl?.selectRoute(id),
    takeFaster: () => ctl?.takeFaster(),
    dismissFaster: () => ctl?.dismissFaster(),
    navigate: (routeId) => ctl?.navigate(routeId),
    stopNav: () => ctl?.stopNav(),
    setCarInfo: (json) => (ctl ? ctl.setCarInfo(json) : (early.carInfo = json)),
    voice: (kind, uri, reqId) =>
      ctl ? ctl.voice(kind, uri, reqId) : (early.voice = [kind, uri, reqId]),
    state: () => ctl?.state() ?? null,
  };

  /** Call window.ArgusCarHost[method] (the Android app); false outside it. */
  function toHost(method, ...args) {
    const host = window.ArgusCarHost;
    if (typeof host?.[method] !== 'function') return false;
    try {
      host[method](...args);
      return true;
    } catch (err) {
      console.warn(`[car] host ${method} failed`, err);
      return false;
    }
  }

  function notReady(method, arg) {
    const error = 'STARTING';
    if (method === 'searchResults')
      toHost(method, arg, JSON.stringify({ results: [], error }));
    else {
      let reqId = null;
      try {
        reqId = JSON.parse(String(arg)).reqId ?? null;
      } catch {
        reqId = null;
      }
      toHost(method, JSON.stringify({ reqId, routes: [], error }));
    }
  }

  // The car display is a second screen on the phone's GPU, rendering while the
  // phone may render too: the lightest tier, a fixed budget of rendered pixels
  // whatever the car's screen (model.js carResolutionScale), and slow ticks
  // for moving layers.
  const dpr = window.devicePixelRatio || 1;
  const app = await bootGlobe(globeEl, {
    onContextChange: bootOpts.onContextChange,
    tier: 'minimal',
    profile: {
      resolutionScale: carResolutionScale(
        window.innerWidth || 1280,
        window.innerHeight || 720,
        dpr,
      ),
      // No cap: Cesium's own compares display frames to the interval with a
      // plain "longer than", and drops every frame that comes a hair early.
      // The follow view paces itself (follow.js), everything else draws only
      // what changed.
      targetFrameRate: undefined,
      animationFps: CAR_ANIMATION_FPS,
    },
  });
  const { viewer } = app;
  const { scene } = viewer;
  const cam = viewer.camera;
  const controls = createCameraControls(viewer);
  const units = unitsForLocale(navigator.language);

  // ------------------------------------------------------------------ HUD
  // The speed, small, bottom left of the free area: the car's own
  // speedometer when the app reads it, else the GPS; NO GPS when neither has
  // spoken for five seconds (an honest blank, not a frozen number).
  const speedValue = h('span.car-speedo__value', {}, '--');
  const speedUnit = h('span.car-speedo__unit', {}, units === 'imperial' ? 'MPH' : 'KM/H');
  const speedo = h('div.car-speedo', { role: 'status' }, speedValue, speedUnit);
  // The posted limit, from OpenStreetMap, where the route knows it.
  const limitValue = h('span.car-limit__value', {}, '');
  const limitSign = h(
    'div.car-limit',
    { hidden: true },
    h('span.car-limit__label', {}, 'LIMIT'),
    limitValue,
  );
  const readout = h('div.car-readout', { hidden: true });
  // The road being driven, beside the speed.
  const roadChip = h('div.car-road', { hidden: true });
  const bottomLeft = h(
    'div.car-bottomleft',
    {},
    readout,
    h('div.car-bottomrow', {}, speedo, limitSign, roadChip),
  );
  const notify = h('div.car-notify');
  // The own-position marker: the icon chosen in SETTINGS (core/ui/selfIcons.js),
  // the same one the phone's globe draws; main hands it over (setSelfIcon).
  const marker = h('div.car-self', { hidden: true, 'aria-hidden': 'true' });
  let selfIcon = DEFAULT_SELF_ICON;
  const drawSelfIcon = (id) => {
    selfIcon = id;
    const art = selfIconPreview(id, 34);
    art.style.display = 'block';
    marker.replaceChildren(art);
  };
  drawSelfIcon(DEFAULT_SELF_ICON);
  // Inside the app Android Auto draws the routing card; the page's own
  // maneuver banner (with its ETA line) is for the browser only. The VEHICLE
  // strip sits top left while parked.
  const inApp = Boolean(window.ArgusCarHost);
  const banner = createNavBanner({ units });
  const vehicleWidget = createVehicleWidget();
  const topLeft = h('div.car-topleft', {}, inApp ? null : banner.el, vehicleWidget.el);
  hud.append(topLeft, bottomLeft, notify, marker);

  // ---------------------------------------------------------------- state
  let fix = null; // { lat, lon, heading, speed, accuracy, t }
  let fromApp = false;
  let speedoOn = true; // the car's LAYERS list: SPEED
  let overlay = null;
  let summary = null;
  let wantLayers = null;
  let layerTimer = null;
  const menus = []; // main's layer menu: kept off screen, driven by setLayers
  const insets = { top: 0, right: 0, bottom: 0, left: 0 };
  let nav = null; // the navigator (setNavigator)
  let navState = null; // its latest NavState
  let preview = null; // { routes, selectedId, dest } while the host previews routes
  let drive = null; // { route, ix, dest, at } while following a route
  let carInfo = null; // the car's own data (setCarInfo)
  let carInfoAt = 0;
  let vehicleInfoOn = true; // the car's LAYERS list: VEHICLE INFO
  let touchedAt = 0; // the driver's last drag, pinch or tap on the map

  // ------------------------------------------------------------ following
  const motion = createMotion();
  const follow = createFollowView(viewer, {
    motion,
    anchor: () => middle(),
    turnZoom: () =>
      drive && navState?.status === 'navigating'
        ? navZoom(navState.progress?.distanceToStepM, fix?.speed)
        : 1,
  });
  const perf = createPerf(scene, {
    active: () => follow.on && (fix?.speed ?? 0) > 2,
    asked: () => follow.fps,
    held: () => follow.pace.held,
  });

  function setFollowing(on, opts) {
    if (on) {
      glide.stop();
      cam.cancelFlight();
      follow.follow(opts);
    } else if (follow.on) {
      cam.cancelFlight();
      follow.release();
    }
    refreshStatus();
  }

  // ------------------------------------------------------- free-look input
  const win = new Cesium.Cartesian2();
  const pickGround = (x, y, result) => {
    win.x = x;
    win.y = y;
    return cam.pickEllipsoid(win, scene.globe.ellipsoid, result);
  };
  // The middle of the part Android Auto leaves free: where the vehicle sits in
  // every view (the owner: centring means the icon is in the centre).
  const middle = () => ({
    x: insets.left + (scene.canvas.clientWidth - insets.left - insets.right) / 2,
    y: insets.top + (scene.canvas.clientHeight - insets.top - insets.bottom) / 2,
  });
  const a = new Cesium.Cartesian3();
  const b = new Cesium.Cartesian3();
  const moved = new Cesium.Cartesian3();

  // Drag the map by dx, dy CSS pixels: the ground follows the finger.
  function panBy(dx, dy) {
    const c = middle();
    if (!pickGround(c.x, c.y, a) || !pickGround(c.x - dx, c.y - dy, b)) return;
    Cesium.Cartesian3.subtract(b, a, moved);
    Cesium.Cartesian3.add(cam.positionWC, moved, moved);
    cam.setView({
      destination: moved,
      orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
    });
    scene.requestRender();
  }

  // A drag, a flick and a pinch, evened out (glide.js) and applied in the very
  // frame that is drawn: preUpdate comes before every one of them.
  const glide = createGlide();
  let pinchAt = null;
  scene.preUpdate.addEventListener(() => {
    if (!glide.active) return;
    if (follow.on) {
      glide.stop(); // RECENTER, or following again: the camera is taken
      return;
    }
    const now = performance.now();
    const { dx, dy, zoom: by } = glide.step(now);
    if (dx || dy) panBy(dx, dy);
    if (by !== 1 && pinchAt) zoomBy(by, pinchAt.x, pinchAt.y);
    touchedAt = now;
    scene.requestRender();
  });

  /** The map is the driver's: a drag or a flick is under way. */
  function takeMap() {
    touchedAt = performance.now();
    if (follow.on) setFollowing(false);
    else cam.cancelFlight();
    scene.requestRender();
  }

  function pan(dx, dy) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    perf.input();
    takeMap();
    glide.drag(dx, dy, performance.now());
  }

  /** The finger left the screen at this speed, CSS px a second. */
  function fling(vx, vy) {
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) return;
    takeMap();
    glide.fling(vx, vy);
  }

  const toward = new Cesium.Cartesian3();
  function zoom(factor, x, y) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    touchedAt = performance.now();
    perf.input();
    // A pinch comes with a point and moves at once; a button without one, and
    // glides there.
    const pinch = Number.isFinite(x) && Number.isFinite(y);
    if (follow.on) {
      // Zooming while following changes the follow range, not the camera.
      follow.zoom(factor, { now: pinch });
      scene.requestRender();
      return;
    }
    cam.cancelFlight();
    if (pinch) {
      pinchAt = { x, y };
      glide.pinch(factor, performance.now());
      scene.requestRender();
      return;
    }
    const c = middle();
    glideZoom(factor, c.x, c.y);
  }

  let zoomLeft = 0; // ln of the zoom a button still has to give
  let zoomAt = null;
  function glideZoom(factor, x, y) {
    zoomLeft += Math.log(factor);
    if (zoomAt) return;
    zoomAt = { x, y, t: performance.now() };
    const step = () => {
      const now = performance.now();
      const part = zoomLeft * (1 - Math.exp(-(now - zoomAt.t) / 70));
      const done = follow.on || Math.abs(zoomLeft) < 0.004;
      zoomAt.t = now;
      if (!follow.on) zoomBy(Math.exp(done ? zoomLeft : part), zoomAt.x, zoomAt.y);
      zoomLeft = done ? 0 : zoomLeft - part;
      if (done) zoomAt = null;
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function zoomBy(factor, x, y) {
    const c = middle();
    const target = pickGround(x, y, a) ?? pickGround(c.x, c.y, a);
    if (!target) {
      controls.zoomStep(factor > 1 ? 1 : -1, Math.min(0.4, Math.abs(1 - 1 / factor)));
      return;
    }
    Cesium.Cartesian3.subtract(target, cam.positionWC, toward);
    const dist = Cesium.Cartesian3.magnitude(toward);
    // Not closer than 150 m to the ground point, not past 20,000 km out.
    const step = clamp(dist * (1 - 1 / factor), dist - 20_000_000, dist - 150);
    Cesium.Cartesian3.normalize(toward, toward);
    cam.move(toward, step);
    scene.requestRender();
  }

  // A tap on the car screen opens or folds the VEHICLE strip when it lands
  // there, else selects what is under it, through main's own picker (Pointer
  // Events on the canvas). A synthetic pointer cannot be captured, so capture
  // is skipped for just these two events.
  function tap(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (vehicleWidget.hit(x, y)) {
      vehicleWidget.toggle();
      return;
    }
    glide.stop(); // a finger on a rolling map holds it
    touchedAt = performance.now();
    const canvas = scene.canvas;
    const init = {
      clientX: x,
      clientY: y,
      pointerId: SYNTHETIC_POINTER,
      pointerType: 'touch',
      isPrimary: true,
      bubbles: true,
      cancelable: true,
      button: 0,
    };
    canvas.setPointerCapture = () => {};
    canvas.releasePointerCapture = () => {};
    try {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
    } finally {
      delete canvas.setPointerCapture;
      delete canvas.releasePointerCapture;
    }
  }

  // In a browser, a real press on the globe takes over from follow mode.
  scene.canvas.addEventListener('pointerdown', (e) => {
    if (!e.isTrusted) return;
    touchedAt = performance.now();
    setFollowing(false);
  });

  // Free look on the move: back to following the vehicle once the driver has
  // left the map alone for a while (model.js shouldResumeFollow). The zoom
  // the driver chose for the follow view stays; RECENTER resets it.
  function maybeResume(now) {
    const fresh = fix && now - fix.t < FIX_STALE_MS;
    if (
      shouldResumeFollow({
        following: follow.on,
        speed: fresh ? fix.speed : NaN,
        idleMs: now - touchedAt,
        busy: Boolean(preview),
      })
    )
      setFollowing(true);
  }

  // ------------------------------------------------------------- location
  /**
   * A fix: `ageMs` is how old it already is (the app replays its last fix when
   * the page comes back, and a stored fix from before the drive is history,
   * not a position): an old one never replaces a newer one, and one past
   * FIX_STALE_MS shows NO GPS instead of a speed.
   */
  function setLocation(
    lat,
    lon,
    heading,
    speed,
    accuracy,
    ageMs = 0,
    { app: pushed = true } = {},
  ) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    if (pushed && !fromApp) {
      fromApp = true;
      stopGeolocation();
    }
    const t = performance.now() - (Number.isFinite(ageMs) ? clamp(ageMs, 0, 864e5) : 0);
    if (fix && t <= fix.t) return;
    const next = {
      lat,
      lon,
      heading: Number.isFinite(heading) ? heading : null,
      speed: Number.isFinite(speed) && speed >= 0 ? speed : null,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      t,
    };
    // Standing still, the GPS wanders a few metres a second: hold the last
    // position, or the view would creep, re-render and refetch every fix.
    // (Checked before speed is derived from positions, which wander too.)
    if (isParkedJitter(fix, next)) {
      next.lat = fix.lat;
      next.lon = fix.lon;
      next.speed ??= 0;
    }
    // A source without a speed: the car's own speedometer, else what the last
    // two positions say.
    if (next.speed === null && carInfo && performance.now() - carInfoAt < 3000)
      next.speed = Number.isFinite(carInfo.speedMps) ? carInfo.speedMps : null;
    if (next.speed === null) next.speed = speedBetween(fix, next);
    next.heading = courseFor(fix, next);
    fix = next;
    motion.fix(fix);
    const fixOut = {
      lat: fix.lat,
      lon: fix.lon,
      heading: fix.heading,
      speed: fix.speed,
      accuracy: fix.accuracy,
      t: Date.now(),
    };
    // The route follows the vehicle (progress, off route, arrival), and the
    // rest of the app sees the phone's fix (core/geo/selfPosition.js; the
    // browser fallback's own fixes reach it without this).
    if (nav && drive) {
      try {
        nav.update(fixOut);
      } catch (err) {
        console.warn('[car] nav update failed', err);
      }
    }
    if (pushed) {
      try {
        shellApp?.selfPosition?.push?.({ ...fixOut, source: 'car' });
      } catch {
        // a main without a self position
      }
    }
    refreshStatus();
    maybeResume(performance.now());
    streets.update();
    follow.wake();
    markerAwake = true;
  }

  // Fallback when the app pushes nothing (a browser, or an older app build).
  let watchId = null;
  function stopGeolocation() {
    if (watchId !== null) navigator.geolocation?.clearWatch(watchId);
    watchId = null;
  }
  setTimeout(() => {
    if (fromApp || !navigator.geolocation) return;
    watchId = navigator.geolocation.watchPosition(
      (p) =>
        setLocation(
          p.coords.latitude,
          p.coords.longitude,
          p.coords.heading,
          p.coords.speed,
          p.coords.accuracy,
          Math.max(0, Date.now() - p.timestamp),
          { app: false },
        ),
      () => {},
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20_000 },
    );
  }, GEO_FALLBACK_MS);

  // The own-position chevron, kept on the vehicle: with every frame while the
  // view moves, and in free look (where the map rests and nothing renders)
  // thirty times a second while the vehicle moves. Only its projection is
  // redone then: the map itself is not drawn again.
  const selfPos = new Cesium.Cartesian3();
  let markerAwake = true;
  let markerAt = 0;
  function placeMarker() {
    const now = performance.now();
    const p = motion.at(now);
    if (!p) return;
    markerAt = now;
    Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 0, Cesium.Ellipsoid.WGS84, selfPos);
    const s = Cesium.SceneTransforms.worldToWindowCoordinates(scene, selfPos, win);
    if (!s) {
      marker.hidden = true;
      return;
    }
    marker.hidden = false;
    const turn = turnsWithHeading(selfIcon)
      ? p.heading - Cesium.Math.toDegrees(cam.heading)
      : 0;
    marker.style.transform = `translate(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px) rotate(${turn.toFixed(1)}deg)`;
  }
  scene.postRender.addEventListener(placeMarker);
  scene.preUpdate.addEventListener(() => {
    if (follow.on || !markerAwake) return;
    const now = performance.now();
    if (now - markerAt < 30) return;
    placeMarker();
    markerAwake = motion.moving(now);
  });

  // -------------------------------------------------------- street names
  const boxOf = (el) => {
    if (el.hidden || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    return r.width ? [r.left - 4, r.top - 4, r.right + 4, r.bottom + 4] : null;
  };
  const streets = createStreetNames(viewer, {
    basemap: () => shellApp?.basemap ?? null,
    // The vehicle, or in free look the ground being looked at.
    car: () => {
      if (follow.on) return fix;
      const c = middle();
      const at = pickGround(c.x, c.y, a);
      const g = at && Cesium.Cartographic.fromCartesian(at);
      return g
        ? {
            lat: Cesium.Math.toDegrees(g.latitude),
            lon: Cesium.Math.toDegrees(g.longitude),
          }
        : fix;
    },
    range: () => {
      const c = middle();
      const at = pickGround(c.x, c.y, a);
      return at ? Cesium.Cartesian3.distance(cam.positionWC, at) : 0;
    },
    clear: () => {
      const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px/.exec(marker.style.transform);
      return [
        m && [m[1] - 20, m[2] - 20, +m[1] + 20, +m[2] + 20],
        [0, 0, insets.left, 9999],
        boxOf(bottomLeft),
        boxOf(topLeft),
      ].filter(Boolean);
    },
    onRoad: () => refreshRoad(),
  });
  function refreshRoad() {
    const name = follow.on ? streets.road() : null;
    roadChip.hidden = !name;
    if (name) put(roadChip, name);
  }

  // --------------------------------------------------------------- layers
  // Main's layer menu is kept off screen: its rows are pressed to switch
  // layers (as a person would) and read back for what is on.
  const rowStates = () =>
    menus
      .flatMap((m) => [...m.querySelectorAll('[data-layer]')])
      .map((row) => ({
        row,
        key: row.dataset.layer,
        on: row.getAttribute('aria-pressed') === 'true',
        loading: Boolean(row.querySelector('.is-load')),
      }));
  /** The layers on, or on their way. */
  const layersOn = () =>
    new Set(
      rowStates()
        .filter((s) => s.on || s.loading)
        .map((s) => s.key),
    );

  function reconcileLayers() {
    if (!wantLayers) return;
    const states = rowStates();
    for (const key of planLayerClicks(states, wantLayers)) {
      states.find((s) => s.key === key)?.row.click();
    }
  }

  // The car's LAYERS list offers the layers this build can show (a keyed
  // layer appears once the phone's proxy has its key) and shows which are
  // on: tell the app whenever either changes (rows change as layers load,
  // switch and fail; what settles is reported).
  let reportedLayers = '';
  let reportTimer = 0;
  function reportLayers() {
    clearTimeout(reportTimer);
    reportTimer = 0;
    const states = rowStates();
    if (!states.length) return;
    const keysOf = (list) => [...new Set(list.map((s) => s.key))].sort();
    const json = JSON.stringify({
      available: keysOf(states),
      on: keysOf(states.filter((s) => s.on || s.loading)),
      // The map icons' size (%), for the car's ICON SIZE row.
      iconSize: shellApp?.settings?.get?.('iconSize') ?? 100,
    });
    if (json === reportedLayers) return;
    reportedLayers = json;
    toHost('layerState', json);
  }
  const reportSoon = () => {
    if (!reportTimer) reportTimer = setTimeout(reportLayers, 250);
  };
  const rowWatch =
    typeof MutationObserver === 'function' ? new MutationObserver(reportSoon) : null;

  /**
   * The car's layers: these (within its car-safe set) on, the others off.
   * `persist` writes the choice to the set the phone shares.
   */
  function chooseLayers(keys, { persist = true } = {}) {
    wantLayers = new Set([...keys].map(String).filter((k) => CAR_LAYER_KEYS.includes(k)));
    intended = new Set(wantLayers);
    reconcileLayers();
    if (persist) sharedLayers?.write([...wantLayers]);
    // Main may still be switching the start layers on one by one: settle
    // once more after that.
    clearTimeout(layerTimer);
    layerTimer = setTimeout(() => {
      reconcileLayers();
      reportLayers();
    }, 3000);
    reportSoon();
  }

  /** A preset from the car's LAYERS list: these layers and no others. */
  function setLayers(keys) {
    if (Array.isArray(keys)) chooseLayers(keys);
  }

  /** One switch in the car's LAYERS list. */
  function toggleLayer(key, on) {
    const k = String(key);
    if (!CAR_LAYER_KEYS.includes(k)) return;
    const next = new Set(intended);
    if (on) next.add(k);
    else next.delete(k);
    chooseLayers(next);
  }

  /** The phone changed the shared layers while the car runs: follow it. */
  function adoptLayers({ on = [], off = [] } = {}) {
    const next = new Set(intended);
    for (const k of off) next.delete(k);
    for (const k of on) next.add(k);
    chooseLayers(next, { persist: false });
  }

  // VEHICLE INFO in the car's LAYERS list: the VEHICLE strip at all.
  function setVehicleInfo(on) {
    vehicleInfoOn = on !== false;
    refreshVehicle();
  }

  // ----------------------------------------------------------------- view
  // AUTO or NORTH (the car's button; older builds saved '3d' or '2d': AUTO).
  function setView(mode) {
    const was = follow.mode;
    follow.setMode(mode);
    // Following, the view moves over by itself; in free look, the new view
    // takes the map back to the vehicle.
    if (follow.mode !== was && !follow.on) setFollowing(true);
  }

  // ICON SIZE in the car's DISPLAY list: every map icon's size (%), the same
  // setting as the phone's SETTINGS > ICONS (shared storage), so the phone
  // opens with it too. The shared record is read first, so what the phone
  // changed meanwhile is kept, not written over.
  function setIconSize(pct) {
    const v = Number(pct);
    if (!ICON_SIZES.includes(v)) return;
    try {
      shellApp?.settings?.reload?.();
      shellApp?.settings?.set('iconSize', v);
    } catch {
      // storage blocked: it still applies this drive
    }
    reportSoon();
  }

  // The phone's settings (icon sizes among them), changed while the car
  // runs, apply here at once: main.js reloads the shared record when the
  // phone page writes it, and this page reads it again whenever the map
  // comes back, in case that event was missed.
  window.addEventListener('storage', (e) => {
    if (e.key === SETTINGS_KEY) reportSoon();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    try {
      if (shellApp?.settings?.reload?.().length) reportSoon();
    } catch {
      // storage blocked
    }
  });

  // SPEED in the car's LAYERS list: the speed readout at all.
  function setSpeedo(on) {
    speedoOn = on !== false;
    refreshStatus();
  }

  // --------------------------------------------------------------- insets
  function setInsets(top, right, bottom, left) {
    const v = [top, right, bottom, left].map((n) =>
      Number.isFinite(n) ? Math.max(0, n) : 0,
    );
    [insets.top, insets.right, insets.bottom, insets.left] = v;
    root.style.setProperty('--car-top', `${insets.top}px`);
    root.style.setProperty('--car-right', `${insets.right}px`);
    root.style.setProperty('--car-bottom', `${insets.bottom}px`);
    root.style.setProperty('--car-left', `${insets.left}px`);
    layoutOverlay();
    // The free part of the screen moved: the follow view re-centres on it.
    follow.wake();
  }

  function layoutOverlay() {
    if (!overlay) return;
    // The tracking boxes keep clear of what sits top left (the browser's
    // banner, the VEHICLE strip while it shows).
    const top = topLeft.getBoundingClientRect().bottom - root.getBoundingClientRect().top;
    overlay.setInsets({
      top: Math.max(insets.top, topLeft.childElementCount ? top : 0),
      right: insets.right,
      bottom: insets.bottom,
      left: insets.left,
    });
  }

  // ----------------------------------------------------------- readouts
  const pad2 = (n) => String(n).padStart(2, '0');
  // Each cell is written only when its text changes: no style or layout work
  // for an unchanged strip, once a second.
  const put = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  function refreshStatus() {
    // Backgrounded (the browser ?shell=car fallback): skip the repaint. The
    // next visible tick catches the fix up, so nothing is lost.
    if (typeof document !== 'undefined' && document.hidden) return;
    const now = performance.now();
    const speed = speedNow(now);
    const located = Boolean(fix) && now - fix.t < FIX_STALE_MS;
    speedo.hidden = !speedoOn;
    put(
      speedValue,
      Number.isFinite(speed)
        ? String(Math.round(speed * (units === 'imperial' ? MPH_PER_MPS : KMH_PER_MPS)))
        : '--',
    );
    // No position for five seconds: say so where the unit was.
    put(speedUnit, located ? (units === 'imperial' ? 'MPH' : 'KM/H') : 'NO GPS');
    speedo.classList.toggle('is-stale', !located);
    const limit =
      speedoOn && located && drive?.at && navState?.status === 'navigating'
        ? speedLimit(limitAt(drive.route, drive.at.along), speed, units)
        : null;
    limitSign.hidden = !limit;
    if (limit) put(limitValue, String(limit.value));
    speedo.classList.toggle('is-over', Boolean(limit?.over));
    refreshRoad();
    refreshVehicle();
  }

  // ------------------------------------------------------------- vehicle
  // The VEHICLE strip: shown once the car has stood still for three seconds
  // (its own speedometer when the app reads it, else the GPS), hidden the
  // moment it moves, never over an active route, and not at all when VEHICLE
  // INFO is off in the car's LAYERS list.
  const parked = createParkedTracker();
  const imperialGallon = usesImperialGallon(navigator.language);
  function speedNow(now) {
    if (carInfo && Number.isFinite(carInfo.speedMps) && now - carInfoAt < 3000)
      return carInfo.speedMps;
    return fix && now - fix.t < FIX_STALE_MS ? fix.speed : null;
  }
  function refreshVehicle() {
    const now = performance.now();
    const still = parked.update(speedNow(now), now);
    const routing = preview || (drive && navState?.status !== 'arrived');
    const view =
      carInfo && vehicleInfoOn ? vehicleView(carInfo, { units, imperialGallon }) : null;
    const was = vehicleWidget.shown;
    if (still && !routing && view?.known) vehicleWidget.show(vehicleChip(view));
    else vehicleWidget.hide();
    if (was !== vehicleWidget.shown) layoutOverlay();
  }

  function setCarInfo(json) {
    let info = json;
    if (typeof json === 'string') {
      try {
        info = JSON.parse(json);
      } catch {
        return;
      }
    }
    if (!info || typeof info !== 'object') return;
    carInfo = info;
    carInfoAt = performance.now();
    refreshVehicle();
  }

  setInterval(() => {
    refreshStatus();
    maybeResume(performance.now());
    streets.update();
    const report = perf.report(performance.now());
    if (report) toHost('perf', JSON.stringify(report));
  }, 1000);
  refreshStatus();

  const pos = new Cesium.Cartesian3();
  const pc = new Cesium.Cartographic();
  const latLonOf = (target) => {
    const p = target?.position?.getValue?.(viewer.clock.currentTime, pos);
    if (!p) return null;
    const c = Cesium.Cartographic.fromCartesian(p, Cesium.Ellipsoid.WGS84, pc);
    return c
      ? {
          lat: Cesium.Math.toDegrees(c.latitude),
          lon: Cesium.Math.toDegrees(c.longitude),
        }
      : null;
  };

  let lastReadout = 0;
  // One line: the next thing on the road, or the target; on a route only where
  // the routing card leaves room for it beside the vehicle, and none while
  // previewing routes.
  const READOUT_ROUTE_MIN_PX = 900;
  function renderReadout() {
    const now = performance.now();
    if (now - lastReadout < 500) return; // calm: twice a second at most
    lastReadout = now;
    const free = (scene.canvas.clientWidth || 0) - insets.left - insets.right;
    if (preview || (drive && free < READOUT_ROUTE_MIN_PX)) {
      readout.hidden = true;
      return;
    }
    const max = 1;
    const here = motion.at(now);
    const rows = [];
    const hub = summary?.hub;
    if (hub?.target) {
      const at = latLonOf(hub.target);
      const near = at && here ? nearestContacts([at], here, 1)[0] : null;
      rows.push(
        row(
          '00',
          hub.label || 'TARGET',
          hub.sub || 'TRACK',
          near?.distanceM,
          near?.bearingDeg,
          true,
        ),
      );
    }
    const contacts = (summary?.contacts ?? [])
      .filter((c) => c.target !== hub?.target)
      .map((c) => ({ ...c, ...latLonOf(c.target) }));
    // What lies ahead first: a driver acts on what is coming (model.js).
    const course = fix && fix.speed > 1 ? fix.heading : null;
    for (const c of nearestContacts(contacts, here, hub?.target ? 0 : max, {
      heading: course,
    })) {
      rows.push(
        row(
          pad2(c.id ?? 0),
          c.label || layerCode(c.key),
          layerCode(c.key),
          c.distanceM,
          c.bearingDeg,
          false,
          c.ahead === true,
        ),
      );
    }
    readout.replaceChildren(...rows);
    readout.hidden = rows.length === 0;
  }

  function row(id, name, kind, distance, bearing, isHub = false, isAhead = false) {
    // The arrow points the way the contact lies on the map: relative to the
    // course in the heading-up views, to north in the north-up one.
    const up = VIEW_MODES[follow.mode].headingUp ? (fix?.heading ?? 0) : 0;
    const rel = Number.isFinite(bearing) && fix ? wrap360(bearing - up) : null;
    return h(
      `div.car-row${isHub ? '.is-hub' : ''}${isAhead ? '.is-ahead' : ''}`,
      {},
      h('span.car-row__id', {}, id),
      h('span.car-row__name', {}, String(name).slice(0, 24)),
      h('span.car-row__kind', {}, String(kind).slice(0, 18)),
      h(
        'span.car-row__range',
        {},
        Number.isFinite(distance) ? formatDistance(distance, units) : '',
      ),
      h(
        'span.car-row__dir',
        { style: rel === null ? { visibility: 'hidden' } : {} },
        h('span.car-row__arrow', { style: { transform: `rotate(${rel ?? 0}deg)` } }, '▲'),
      ),
    );
  }

  // ----------------------------------------------------------- navigation
  // The Android Auto screens drive this through the bridge: search(query,
  // reqId) -> ArgusCarHost.searchResults(reqId, json); preview(place, opts)
  // -> ArgusCarHost.routes(json); navigate(routeId); stopNav(). Progress goes
  // back as ArgusCarHost.nav(json), at most once a second plus at once on a
  // new step or status (nav.js createNavGate).
  const side = drivingSideFor(navigator.language);
  const routeView = createRouteView(viewer);
  const navGate = createNavGate();
  let navUnsub = null;
  let navTimer = 0;
  let previewSeq = 0;

  function log(level, title, err) {
    if (level === 'warn') console.warn(`[car] ${title}`, err);
    try {
      shellApp?.logs?.add?.({
        level,
        source: 'car',
        title,
        body: String(err?.message ?? err ?? ''),
      });
    } catch {
      // no log store in this build
    }
  }

  function parseJson(v) {
    if (v && typeof v === 'object') return v;
    try {
      return JSON.parse(String(v));
    } catch {
      return null;
    }
  }

  // How long a press may wait for the navigator and the first position.
  const STARTING_MS = 8000;
  const waitFor = (ok, ms) =>
    new Promise((resolve) => {
      const t0 = performance.now();
      const tick = () => {
        if (ok()) resolve(true);
        else if (performance.now() - t0 >= ms) resolve(false);
        else setTimeout(tick, 60);
      };
      tick();
    });

  // Where to plan from and search near: the car's fix, else the app's.
  function currentPosition() {
    if (fix) return { lat: fix.lat, lon: fix.lon };
    try {
      const p = shellApp?.selfPosition?.get?.();
      if (Number.isFinite(p?.lat) && Number.isFinite(p?.lon))
        return { lat: p.lat, lon: p.lon };
    } catch {
      // no self position
    }
    return null;
  }

  /**
   * Where to search near: the position now, else the last one known (kept a
   * week on the device), else a short wait for the first. Without any,
   * "walmart" would be the best Walmart in the world.
   */
  async function searchCentre(waitMs = SEARCH_FIX_MS) {
    const last = () => {
      const p = currentPosition() ?? shellApp?.selfPosition?.lastKnown?.();
      return Number.isFinite(p?.lat) && Number.isFinite(p?.lon)
        ? { lat: p.lat, lon: p.lon }
        : null;
    };
    return last() ?? ((await waitFor(() => Boolean(last()), waitMs)) ? last() : null);
  }

  function setNavigator(next) {
    if (next === nav) return;
    navUnsub?.();
    navUnsub = null;
    nav = next && typeof next.plan === 'function' ? next : null;
    if (typeof nav?.subscribe === 'function') navUnsub = nav.subscribe(onNavState);
  }

  let typed = null; // the half-typed search under way
  async function search(query, reqId, typing = false) {
    const id = String(reqId ?? '');
    const q = String(query ?? '')
      .trim()
      .slice(0, 200);
    const reply = (body) => toHost('searchResults', id, JSON.stringify(body));
    if (!q) return reply({ results: [] });
    if (!(await waitFor(() => nav, STARTING_MS)))
      return reply({ results: [], error: 'NAVIGATION OFFLINE' });
    const here = q === '@saved' ? currentPosition() : await searchCentre();
    // Half a word and no idea where: nothing worth showing.
    if (!here && typing) return reply({ results: [], error: 'NO POSITION' });
    // The next letters make the last ones' search pointless.
    if (q !== '@saved') {
      typed?.abort();
      typed = typing ? new AbortController() : null;
    }
    const signal = typing ? typed?.signal : undefined;
    try {
      const places = await nav.search(q, {
        near: here ?? undefined,
        limit: 8,
        typing: Boolean(typing),
        signal,
      });
      reply(searchPayload(places, here, units));
    } catch (err) {
      if (signal?.aborted) return reply({ results: [], error: 'SUPERSEDED' });
      log('warn', 'SEARCH FAILED', err);
      reply({ results: [], error: 'SEARCH FAILED' });
    }
  }

  async function previewRoutes(placeJson, optsJson) {
    const place = parseJson(placeJson);
    const opts = parseJson(optsJson) ?? {};
    const reqId = opts.reqId ?? null;
    const reply = (body) => toHost('routes', JSON.stringify(body));
    const lat = Number(place?.lat);
    const lon = Number(place?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon))
      return reply({ reqId, routes: [], error: 'NO DESTINATION' });
    const dest = { ...place, lat, lon, name: String(place.name ?? '') };
    // Pressed while the map is still starting: wait for it, not an error.
    const seq = (previewSeq += 1);
    await waitFor(() => nav && currentPosition(), STARTING_MS);
    if (seq !== previewSeq) return;
    if (!nav) return reply({ reqId, routes: [], error: 'NAVIGATION OFFLINE' });
    const from = currentPosition();
    if (!from) return reply({ reqId, routes: [], error: 'NO POSITION' });
    try {
      const routes = await nav.plan(from, dest, {
        mode: 'drive',
        avoidHighways: Boolean(opts.avoidHighways),
        traffic: true,
        // The lights decide which is quickest: a moment for their count, and
        // what comes later is ranked again (onNavState).
        signalWaitMs: 2500,
      });
      if (seq !== previewSeq) return; // a newer request (or a stop) came first
      const list = (routes || []).filter((r) => r?.geometry?.length >= 2).slice(0, 3);
      if (!list.length) return reply({ reqId, routes: [], error: 'NO ROUTE' });
      showPreview(list, dest);
      preview.resend = () => {
        preview.sent = ranking(preview.routes);
        reply(routesPayload(preview.routes, units, reqId));
      };
      preview.resend();
    } catch (err) {
      if (seq !== previewSeq) return;
      log('warn', 'ROUTE FAILED', err);
      reply({ reqId, routes: [], error: 'NO ROUTE' });
    }
  }

  // AVOID HWY changed while driving: a new route to the same place. The one
  // being driven stays until it is there, and if none comes.
  async function replanRoute(optsJson) {
    const opts = parseJson(optsJson) ?? {};
    const reqId = opts.reqId ?? null;
    try {
      const route = await nav.replan({ avoidHighways: Boolean(opts.avoidHighways) });
      if (route) toHost('routes', JSON.stringify(routesPayload([route], units, reqId)));
    } catch (err) {
      log('warn', 'ROUTE NOT CHANGED', err);
      toHost('routes', JSON.stringify({ reqId, routes: [], error: 'NO ROUTE' }));
    }
  }

  const ranking = (routes) => routes.map((r) => `${r.id}:${r.signals ?? ''}`).join();

  // The routes' traffic lights were counted after the list was shown: the
  // quickest may be another one now, so the list goes out again in its new
  // order (the driver's own choice stays chosen).
  function rerank(state) {
    if (!preview?.resend || state?.status !== 'previewing') return;
    const now = (state.routes ?? []).filter((r) => preview.routes.includes(r));
    if (now.length !== preview.routes.length || ranking(now) === preview.sent) return;
    preview.routes = now;
    if (!preview.picked && preview.selectedId !== now[0].id) {
      preview.selectedId = now[0].id;
      routeView.showPreview(now, preview.selectedId, preview.dest);
    }
    preview.resend();
  }

  function showPreview(routes, dest) {
    preview = { routes, selectedId: routes[0].id, dest };
    if (drive) endDrive();
    routeView.showPreview(routes, preview.selectedId, dest);
    fitPreview();
  }

  // Frame the routes in the part of the screen the host's cards leave free:
  // the box is widened by the share of the screen each inset covers.
  function fitPreview() {
    if (preview) fitBounds(routeView.bounds(preview.routes, preview.dest));
  }

  // The whole route of the drive (ROUTE OVERVIEW by voice): free look, so
  // the map follows the vehicle again by itself after a while.
  function overview() {
    if (drive) fitBounds(routeView.bounds([drive.route], drive.dest));
  }

  function fitBounds(b) {
    if (!b) return;
    let [w, s, e, n] = b;
    const padX = (e - w) * 0.1 + 0.002;
    const padY = (n - s) * 0.1 + 0.002;
    w -= padX;
    e += padX;
    s -= padY;
    n += padY;
    const W = scene.canvas.clientWidth || 1;
    const H = scene.canvas.clientHeight || 1;
    const top = Math.max(insets.top, topLeft.getBoundingClientRect().bottom);
    const fullX = (e - w) / Math.max(0.25, 1 - (insets.left + insets.right) / W);
    const fullY = (n - s) / Math.max(0.25, 1 - (top + insets.bottom) / H);
    w -= (fullX * insets.left) / W;
    e += (fullX * insets.right) / W;
    n += (fullY * top) / H;
    s -= (fullY * insets.bottom) / H;
    setFollowing(false);
    cam.flyTo({
      destination: Cesium.Rectangle.fromDegrees(w, Math.max(-89, s), e, Math.min(89, n)),
      duration: 1.2,
    });
  }

  function selectRoute(id) {
    if (!preview) return;
    const key = String(id);
    if (!preview.routes.some((r) => r.id === key)) return;
    if (preview.selectedId === key) return;
    preview.picked = true;
    nav?.select?.(key);
    preview.selectedId = key;
    routeView.showPreview(preview.routes, key, preview.dest);
  }

  function navigateTo(routeId) {
    const routes = preview?.routes ?? navState?.routes ?? [];
    const route = routes.find((r) => r.id === String(routeId)) ?? routes[0];
    if (!nav || !route) {
      log('warn', 'NAVIGATE: NO ROUTE', routeId);
      navState = { status: 'idle' };
      pushNav(true);
      return;
    }
    const dest = preview?.dest ?? navState?.destination ?? null;
    preview = null;
    startDrive(route, dest);
    try {
      nav.start(route);
    } catch (err) {
      log('warn', 'NAVIGATE FAILED', err);
    }
    // Back to the vehicle, heading up.
    follow.resetZoom();
    setFollowing(true);
  }

  function startDrive(route, dest) {
    drive = { route, ix: indexRoute(route.geometry), dest, at: null };
    routeView.showActive(route, dest);
    navGate.reset();
    refreshStatus();
  }

  function endDrive() {
    if (!drive && !preview) return;
    drive = null;
    motion.route(null);
    follow.wake();
    routeView.clear();
    banner.hide();
    refreshStatus();
  }

  function onNavState(state) {
    navState = state;
    const status = state?.status ?? 'idle';
    rerank(state);
    offerFaster(state);
    if (['navigating', 'rerouting', 'arrived'].includes(status) && state.route) {
      // A reroute brings a new route: draw it in place of the old one.
      if (!drive || drive.route.id !== state.route.id)
        startDrive(state.route, state.destination ?? drive?.dest ?? null);
      if (fix && drive.ix.n >= 2 && !state.progress?.offRoute) {
        drive.at = locateOnRoute(drive.ix, fix.lat, fix.lon, drive.at?.index ?? 0);
        motion.route(drive.ix, drive.at.along, fix.t, drive.at.off);
        routeView.setProgress(drive.at);
      } else if (state.progress?.offRoute) {
        motion.route(null);
      }
    } else if (status === 'idle' && drive) {
      endDrive();
    }
    pushNav();
  }

  // Live traffic found a quicker way (core/nav/navigator.js): offered once on
  // the car screen, taken only when the driver says so.
  let offered = null;
  function offerFaster(state) {
    const f = state?.faster ?? null;
    if (f?.route === offered) return;
    offered = f?.route ?? null;
    toHost('faster', JSON.stringify(fasterPayload(f)));
  }

  function stopNav() {
    previewSeq += 1; // a plan still on its way is dropped
    const had = Boolean(drive || preview);
    navState = { status: 'idle' };
    try {
      nav?.stop?.();
    } catch (err) {
      log('warn', 'STOP FAILED', err);
    }
    preview = null;
    endDrive();
    routeView.clear();
    navGate.reset();
    pushNav(true);
    if (had) ctl.recenter();
  }

  // ------------------------------------------------------------ voice
  // A destination or a navigation action spoken to Gemini or Google
  // Assistant, which Android Auto hands over as a geo: URI (the assistant
  // listens; this only reads its text: core/nav/geoIntent.js). A place is
  // searched like WHERE TO, near the vehicle; the answer goes back to the app
  // (ArgusCarHost.voice), which shows the route (and drives it) or the list,
  // or puts the answer on the screen. A newer request drops an older one.
  let voiceSeq = 0;
  const VOICE_WAIT_MS = 15_000;
  const NAMESAKE_WAIT_MS = 2500;

  async function voice(kind, uri, reqId) {
    const id = String(reqId ?? '').slice(0, 40);
    const mine = (voiceSeq += 1);
    const reply = (body) => toHost('voice', JSON.stringify({ reqId: id, ...body }));
    const req = parseGeoIntent(uri, kind === 'search' ? 'search' : 'navigate');
    if (!req)
      return reply({ kind: 'message', message: 'ARGUS COULD NOT READ THAT PLACE' });
    if (req.kind === 'action') return reply(voiceAction(req.act));
    // Started by the request itself, the navigator and the first position
    // may still be on their way.
    await waitFor(() => nav, VOICE_WAIT_MS);
    if (mine !== voiceSeq) return;
    if (!nav)
      return reply({ kind: 'message', message: 'MAP STARTING. ASK AGAIN IN A MOMENT.' });
    const avoid = req.avoid.highways ? { avoidHighways: true } : {};
    const here = await searchCentre(req.dest ? 0 : VOICE_WAIT_MS);
    if (mine !== voiceSeq) return;
    // A named point: looked up only to see whether nearer places carry the
    // same name, so it never holds the drive back for long.
    if (req.dest) {
      const { name } = req.dest;
      const same =
        name && here && req.kind === 'navigate'
          ? await Promise.race([
              nav.search(name, { near: here, limit: 8 }).catch(() => []),
              new Promise((r) => setTimeout(() => r([]), NAMESAKE_WAIT_MS)),
            ])
          : [];
      if (mine !== voiceSeq) return;
      const { results } = searchPayload(same, here, units);
      return reply({ ...planGeoIntent(req, results), ...avoid });
    }
    let places;
    try {
      places = await nav.search(req.query, {
        near: req.near ?? here ?? undefined,
        limit: 8,
      });
    } catch (err) {
      log('warn', 'VOICE SEARCH FAILED', err);
      if (mine === voiceSeq) reply({ kind: 'message', message: 'SEARCH FAILED' });
      return;
    }
    if (mine !== voiceSeq) return;
    const { results } = searchPayload(places, here, units);
    reply({ ...planGeoIntent(req, results), ...avoid });
  }

  // What the page does itself (follow, overview, the traffic layer); the app
  // ends the route and changes the highway choice, and shows the message.
  function voiceAction(act) {
    const a = answerGeoAction(act, {
      nav: navPayload(navState ?? { status: 'idle' }, { units, side }),
      trafficAvailable: rowStates().some((r) => r.key === 'trafficflow'),
      units,
      clock: (ms) =>
        new Date(ms).toLocaleTimeString(navigator.language || undefined, {
          hour: 'numeric',
          minute: '2-digit',
        }),
    });
    if (a.follow) ctl.recenter();
    if (a.overview) overview();
    if (a.layer) toggleLayer(a.layer, a.on);
    return { kind: 'action', ...a };
  }

  function pushNav(force = false) {
    clearTimeout(navTimer);
    navTimer = 0;
    const payload = navPayload(navState ?? { status: 'idle' }, { units, side });
    if (!inApp) {
      const was = banner.el.hidden;
      banner.update(payload);
      // The banner pushes the strip down: the overlay's frame follows.
      if (was !== banner.el.hidden) layoutOverlay();
      return;
    }
    const now = performance.now();
    const verdict = force ? 'send' : navGate.decide(payload, now);
    if (verdict === 'skip') return;
    if (verdict === 'later') {
      navTimer = setTimeout(() => pushNav(), navGate.wait(now));
      return;
    }
    if (toHost('nav', JSON.stringify(payload))) navGate.sent(payload, now);
  }

  // ------------------------------------------------------------- control
  ctl = {
    pan,
    fling,
    zoom,
    tap,
    recenter() {
      perf.input();
      follow.resetZoom();
      // Back from wherever free look left the camera, then follow.
      setFollowing(true);
    },
    setLocation,
    setLayers,
    toggleLayer,
    adoptLayers,
    setVehicleInfo,
    setSpeedo,
    setIconSize,
    setInsets,
    setView,
    search,
    preview: previewRoutes,
    replan: replanRoute,
    selectRoute,
    takeFaster: () => nav?.takeFaster?.(),
    dismissFaster: () => nav?.dismissFaster?.(),
    navigate: navigateTo,
    stopNav,
    setCarInfo,
    voice,
    state: () => ({
      following: follow.on,
      rangeScale: follow.scale,
      view: follow.mode,
      road: streets.road(),
      streets: streets.shown(),
      perf: perf.last(),
      fix: fix && { ...fix },
      layers: wantLayers ? [...wantLayers] : null,
      layersOn: [...layersOn()].sort(),
      insets: { ...insets },
      nav: navState?.status ?? (nav ? 'idle' : 'offline'),
      route: drive ? drive.route.id : null,
      preview: preview ? preview.routes.map((r) => r.id) : null,
      vehicle: vehicleWidget.shown,
      vehicleOpen: vehicleWidget.open,
      vehicleInfo: vehicleInfoOn,
      limit: limitSign.hidden ? null : limitValue.textContent,
      speedo: speedoOn ? speedValue.textContent + ' ' + speedUnit.textContent : null,
    }),
  };

  shellApp = {
    ...app,
    shell: 'car',
    /**
     * Place a component. The car shows only notifications (critical ones, by
     * CSS) and keeps the layer menu off screen for setLayers; everything else
     * (menus, search, panels, terminal) has no place on a car display.
     */
    mount(slot, el) {
      if (!el) return;
      if (slot === 'notify') notify.appendChild(el);
      else if (slot === 'layers') {
        menus.push(el);
        rowWatch?.observe(el, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['aria-pressed', 'class'],
        });
        reconcileLayers();
        reportLayers();
      }
    },
    attachOverlay(o) {
      overlay = o;
      // Boxes on the nearest few contacts; no viewport frame and corner
      // readouts (state, object count, SIG / TRK) on a car screen.
      o.setOptions({ density: 'low', frame: false, mesh: false });
      o.subscribe((s) => {
        summary = s;
        renderReadout();
      });
      layoutOverlay();
    },
    focusTarget() {},
    showTab() {},
    setClean() {},
    // Satellite pass predictions: the vehicle's own position.
    observer: async () => (fix ? { latitude: fix.lat, longitude: fix.lon } : null),
    /** The own-position icon chosen in SETTINGS (main passes it on change). */
    setSelfIcon: (id) => drawSelfIcon(id),
    /**
     * Hand the car its navigator (core/nav/navigator.js createNavigator), once
     * main has a proxy client; until then searches and plans answer
     * NAVIGATION OFFLINE. Anything with search/plan/start/stop/update/
     * subscribe will do (the harness passes a fake with canned routes).
     */
    setNavigator,
  };
  if (early.insets) setInsets(...early.insets);
  if (early.view) setView(early.view);
  if (early.location) setLocation(...early.location);
  if (early.layers) setLayers(early.layers);
  for (const [key, on] of early.toggles ?? []) toggleLayer(key, on);
  if (early.vehicleInfo !== undefined) setVehicleInfo(early.vehicleInfo);
  if (early.speedo !== undefined) setSpeedo(early.speedo);
  if (early.iconSize !== undefined) setIconSize(early.iconSize);
  if (early.carInfo) setCarInfo(early.carInfo);
  if (bootOpts.navigator) setNavigator(bootOpts.navigator);
  if (early.voice) voice(...early.voice);
  // Tell the app the page is listening, so it sends the current state.
  try {
    window.ArgusCarHost?.ready?.();
  } catch {
    // not inside the app
  }
  return shellApp;
}

export const shellName = 'car';
