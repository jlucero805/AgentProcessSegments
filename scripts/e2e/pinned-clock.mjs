// Fixed clock for the screenshot fixture.
//
// The capture browser and the spawned brain otherwise read the host wall clock
// independently, so relative ages, "next run" times, retention notes, the budget
// month, and usage/scorecard buckets change on every run. The fixture uses one
// explicit UTC instant so two captures of the same build and browser are
// byte-identical. Nothing here is host-configurable: a proof must not change
// what it proves.
export const SCREENSHOT_NOW = Date.parse('2026-12-02T21:47:00.000Z');

/**
 * Replace `target.Date` with a subclass pinned to `now`.
 *
 * No-argument construction and `Date.now()` return the fixed instant; every
 * argument form, `Date.parse`, `Date.UTC`, and the prototype stay intact. The
 * function is deliberately self-contained because Puppeteer serializes it for
 * `page.evaluateOnNewDocument`, and the `--import` preload calls it in Node.
 */
export function installPinnedClock(now = SCREENSHOT_NOW, target = globalThis) {
  const RealDate = target.Date;
  class PinnedDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [now] : args));
    }

    static now() {
      return now;
    }
  }
  target.Date = PinnedDate;
}
