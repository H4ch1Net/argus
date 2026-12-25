import { createPace, frameDue } from './pace.js';
import { animationFps, drivenByLoop } from './renderMode.js';

// The render loop, in place of Cesium's own. Three things Cesium's does not do:
//
//   - an even pace: its cap draws when a frame took "longer than" the interval,
//     so on a display whose frames come a hair early it skips one and then
//     draws two in a row (a 30 fps cap reads as 17 and 50 ms)
//   - animation on the same clock: what moves (core/scene/renderMode.js) asks
//     for a rate, and the loop draws on the display frames that fit it, where
//     a timer of its own would beat against them
//   - carrying on: one frame that throws ends Cesium's loop for good, with a
//     panel over the globe; here it is reported and the next frame drawn, and
//     only a run of failures stops it
//
// The cap is viewer.targetFrameRate, read live as before (undefined: none); an
// animation that asks for more (following your position) lifts it, as long as
// the device keeps up.

const GIVE_UP_AFTER = 30; // frames failing in a row

/**
 * @param {import('cesium').Viewer} viewer  made with useDefaultRenderLoop: false
 * @param {{ onError?: (err: Error, fatal: boolean) => void }} [opts]
 * @returns {{ stop: () => void, pace: ReturnType<typeof createPace> }}
 */
export function startRenderLoop(viewer, { onError } = {}) {
  const { scene } = viewer;
  const pace = createPace();
  let raf = 0;
  let last = 0; // the last display frame used
  let animated = 0; // the last one asked for by an animation
  let failed = 0;
  let stopped = false;
  drivenByLoop(scene, true);

  function frame(t) {
    if (stopped || viewer.isDestroyed()) return;
    raf = requestAnimationFrame(frame);
    const wanted = pace.limit(animationFps(scene));
    // Animation keeps its own rate: waiting for the cap's next frame would
    // turn 20 a second into 15.
    const moving = wanted > 0 && frameDue(t - animated, wanted);
    if (!moving && !frameDue(t - last, viewer.targetFrameRate)) return;
    if (moving) {
      pace.sample(t - animated, wanted);
      animated = t;
      scene.requestRender();
    }
    last = t;
    try {
      viewer.resize();
      viewer.render();
      failed = 0;
    } catch (err) {
      failed += 1;
      const fatal = failed >= GIVE_UP_AFTER;
      if (failed === 1 || fatal) {
        console.error('[argus] a frame failed', err);
        onError?.(err, fatal);
      }
      if (fatal) stop();
      else scene.requestRender();
    }
  }
  raf = requestAnimationFrame(frame);

  function stop() {
    stopped = true;
    cancelAnimationFrame(raf);
    drivenByLoop(scene, false);
  }
  return { stop, pace };
}
