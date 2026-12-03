// One fixture instant for the screenshot capture. The seed, the spawned server,
// and the capture browser all run at this time so a rerun on a different day
// produces the same images. Moving the pin is a deliberate recapture, not a
// routine capture-day change.
export const PINNED_NOW = Date.UTC(2026, 11, 2, 21, 47, 45);

/**
 * Replace `target.Date` with a clock pinned at `epoch`.
 *
 * Only the implicit "now" is frozen: `Date.now()`, argless `new Date()`, and
 * `Date()` return the pin, while explicit `new Date(value)`, `Date.parse`, and
 * `Date.UTC` keep their normal behavior. Timers are untouched, so polling and
 * `setTimeout` still progress normally.
 *
 * Keep this function self-contained (no imports or module-scope references):
 * `scripts/screenshots.mjs` serializes its source into the capture page through
 * `page.evaluateOnNewDocument`.
 */
export function installPinnedDate(epoch = PINNED_NOW, target = globalThis) {
  const RealDate = target.Date;

  function PinnedDate(...args) {
    if (!new.target) return new RealDate(epoch).toString();
    return args.length === 0 ? new RealDate(epoch) : new RealDate(...args);
  }

  Object.setPrototypeOf(PinnedDate, RealDate);
  PinnedDate.prototype = RealDate.prototype;
  PinnedDate.now = () => epoch;
  target.Date = PinnedDate;
}
