// What the car map really achieves on this phone, measured where it runs: the
// container it was built in has no Adreno, no Android Auto and no road. Every
// 15 seconds of driving it sums up the frames drawn, the late ones, the
// display's own rate and how long a touch or a button takes to show; the app
// keeps the drive's figures for the phone's Settings (CAR GPS). Nothing is
// sent anywhere.

const EVERY_MS = 15_000;
const LATE_MS = 50;

/**
 * @param {{ postRender: object, preUpdate: object }} scene
 * @param {{ active: () => boolean, asked: () => number, held: () => boolean,
 *   now?: () => number }} opts
 *   active: the vehicle moves and the map follows it; asked: the frame rate
 *   wanted right now (model.js frameFps); held: 60 fps given up
 */
export function createPerf(
  scene,
  { active, asked, held, now = () => performance.now() },
) {
  let since = null; // when this stretch of driving began
  let frames = 0;
  let ticks = 0;
  let late = 0;
  let wanted = 0; // frames that would have been drawn at the rate asked for
  let worst = 0;
  let lastFrame = 0;
  let touchAt = 0;
  let touches = [];
  let last = null;

  const reset = () => {
    since = null;
    frames = ticks = late = worst = wanted = 0;
    lastFrame = 0;
  };

  scene.preUpdate.addEventListener(() => {
    if (since !== null) ticks += 1;
  });
  scene.postRender.addEventListener(() => {
    const t = now();
    if (touchAt) {
      touches.push(t - touchAt);
      if (touches.length > 200) touches.shift();
      touchAt = 0;
    }
    if (!active()) {
      lastFrame = 0;
      return;
    }
    since ??= t;
    if (lastFrame) {
      const gap = t - lastFrame;
      frames += 1;
      wanted += (gap * asked()) / 1000;
      if (gap > LATE_MS + 20) late += 1;
      if (gap > worst) worst = gap;
    }
    lastFrame = t;
  });

  return {
    /** A touch or a button reached the page: the next frame shows it. */
    input() {
      touchAt ||= now();
    },
    /** A summary once EVERY_MS of driving are in, else null. */
    report(t) {
      if (since === null) return null;
      if (!active()) {
        // Stopped at a light: this stretch is too short to say anything.
        if (t - since < EVERY_MS) reset();
        return null;
      }
      const s = (t - since) / 1000;
      if (s * 1000 < EVERY_MS) return null;
      const sorted = [...touches].sort((a, b) => a - b);
      last = {
        fps: Math.round(frames / s),
        asked: Math.round(wanted / s),
        display: Math.round(ticks / s),
        late,
        worstMs: Math.round(worst),
        touchMs: sorted.length ? Math.round(sorted[sorted.length >> 1]) : null,
        held: held(),
        seconds: Math.round(s),
      };
      touches = [];
      reset();
      return last;
    },
    last: () => last,
  };
}
