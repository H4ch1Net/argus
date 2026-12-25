// Frame pacing decisions, pure (no Cesium, no DOM): when the next frame is due,
// and whether the device keeps up with the rate it is asked for.

/** Display frames never land on an interval to the millisecond: this early is on time. */
export const FRAME_SLACK_MS = 4;

/** Whether a frame is due `sinceMs` after the last one, at `fps` (0 or none: always). */
export const frameDue = (sinceMs, fps) =>
  !(fps > 0) || sinceMs >= 1000 / fps - FRAME_SLACK_MS;

/**
 * The frame rate the device actually keeps up. An even 30 reads smoother than
 * a 60 that keeps missing: when frames asked for at 60 come late for a while
 * (the median of the last 90 over 24 ms), 60 is off the table for a minute,
 * then tried again (twice as long after each failure, up to eight minutes).
 */
export function createPace({ now = () => performance.now() } = {}) {
  const N = 90;
  const seen = [];
  let holdUntil = 0;
  let hold = 60_000;
  return {
    limit: (fps) => (now() < holdUntil ? Math.min(30, fps) : fps),
    sample(ms, fps) {
      if (fps < 60 || now() < holdUntil || ms > 250) return;
      seen.push(ms);
      if (seen.length < N) return;
      const median = [...seen].sort((a, b) => a - b)[N >> 1];
      seen.length = 0;
      if (median > 24) {
        holdUntil = now() + hold;
        hold = Math.min(480_000, hold * 2);
      }
    },
    get held() {
      return now() < holdUntil;
    },
  };
}
