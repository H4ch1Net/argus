// The phone's link to the car screen. The phone app and its Android Auto map
// run in one process (android/.../car/CarLink.kt), so a destination set on
// the phone goes straight to the car, and the phone shows where the car is
// driving. With no car connected the destination waits for the next drive.
// Only in the Android app: anywhere else `available` is false.

const NONE = Object.freeze({ connected: false, waiting: null, nav: null });

/** The app's report as this module's state; anything unreadable is "no car". */
export function readCarState(json) {
  let o = json;
  if (typeof json === 'string') {
    try {
      o = JSON.parse(json);
    } catch {
      return NONE;
    }
  }
  if (!o || typeof o !== 'object') return NONE;
  const driving = ['navigating', 'rerouting', 'arrived'].includes(o.nav?.status);
  const num = (v) => (Number.isFinite(v) ? v : null);
  return {
    connected: Boolean(o.connected),
    waiting: typeof o.waiting === 'string' && o.waiting ? o.waiting : null,
    nav:
      o.connected && driving
        ? {
            status: o.nav.status,
            name: String(o.nav.destination?.name ?? ''),
            eta: num(o.nav.eta),
            distanceRemainingM: num(o.nav.distanceRemainingM),
            durationRemainingS: num(o.nav.durationRemainingS),
          }
        : null,
  };
}

/**
 * @param {{ host?: object|null, bridge?: object|null }} [deps]
 *   host: window.ArgusAndroid; bridge: window.argusHost, where the app calls
 *   car(json) on every change.
 */
export function createCarLink({ host = null, bridge = null } = {}) {
  const available = typeof host?.sendToCar === 'function';
  const listeners = new Set();
  let state = NONE;
  function read(json) {
    state = readCarState(json);
    for (const fn of listeners) fn(state);
  }
  const call = (name, ...args) => {
    try {
      return host[name](...args);
    } catch {
      return null; // an app that went away mid-call
    }
  };
  if (available) {
    if (bridge) bridge.car = read;
    state = readCarState(call('carState'));
  }
  return {
    available,
    get state() {
      return state;
    },
    /** Read it again (the page was hidden, and missed what the app sent). */
    refresh() {
      if (available) read(call('carState'));
    },
    /**
     * Send a destination. 'car': on the car screen now, and driving to it;
     * 'saved': waiting for the next time the car connects; null: refused.
     * @param {{ lat: number, lon: number, name?: string, detail?: string }} place
     */
    send(place, { avoidHighways = false } = {}) {
      if (!available || !Number.isFinite(place?.lat) || !Number.isFinite(place?.lon))
        return null;
      const said = call(
        'sendToCar',
        JSON.stringify({
          place: {
            lat: place.lat,
            lon: place.lon,
            name:
              String(place.name ?? '').slice(0, 120) ||
              `${place.lat.toFixed(5)}, ${place.lon.toFixed(5)}`,
            detail: String(place.detail ?? '').slice(0, 160),
          },
          avoidHighways: Boolean(avoidHighways),
        }),
      );
      return said === 'car' || said === 'saved' ? said : null;
    },
    /** End the car's route, or forget the destination that waits for it. */
    end() {
      if (available) call('endCarRoute');
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
