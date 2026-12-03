// One pinned instant for the screenshot fixture, the capture browser, and the
// spawned brain. Committed images must change only when the product or fixture
// changes, not because the capture ran on a different day.
//
// A deliberate screenshot refresh that needs new date labels moves this literal
// in the same reviewed change. Never derive it from the host clock or let an
// inherited APS_*/SBOX_* value decide it.
export const SCREENSHOT_NOW_ISO = '2026-12-03T12:00:00.000Z';
export const SCREENSHOT_NOW_MS = Date.parse(SCREENSHOT_NOW_ISO);

/**
 * Replace a realm's Date so an implicit "now" is pinned.
 *
 * Kept self-contained so Puppeteer can serialize it into the capture page with
 * `page.evaluateOnNewDocument(installPinnedClock, SCREENSHOT_NOW_MS)`. Explicit
 * date construction, Date.parse, and Date.UTC keep their normal behavior, and
 * timers are untouched: only clock reads that would leak the capture day move.
 */
export function installPinnedClock(now, target = globalThis) {
  const RealDate = target.Date;

  function PinnedDate(...args) {
    if (!new.target) return new RealDate(now).toString();
    if (args.length === 0) return new RealDate(now);
    return new RealDate(...args);
  }

  PinnedDate.now = () => now;
  PinnedDate.parse = RealDate.parse;
  PinnedDate.UTC = RealDate.UTC;
  PinnedDate.prototype = RealDate.prototype;
  target.Date = PinnedDate;
}
