// Capture-environment reporting for scripts/screenshots.mjs.
//
// The committed images are rendered by a real Chromium, so the browser build,
// host OS, and installed fonts can change pixels even when the fixture clock and
// locale are pinned. The capture prints this summary before the first shot so a
// byte change has an explanation. This module stays pure so its tests need no
// browser, Chrome, or built SPA.
export const CAPTURE_BROWSER_ARGS = Object.freeze([
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--lang=en-US',
]);

function nonEmpty(value, fallback = 'unknown') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function viewportText(viewport) {
  if (
    !viewport ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height)
  ) {
    return 'unknown';
  }
  const scale = Number.isFinite(viewport.deviceScaleFactor) ? viewport.deviceScaleFactor : 1;
  return `${viewport.width}x${viewport.height} @ ${scale}x`;
}

function platformFontsText(platformFonts) {
  if (!Array.isArray(platformFonts)) return 'unavailable';
  const names = [...new Set(platformFonts.filter((name) => typeof name === 'string' && name))];
  return names.length > 0 ? names.sort().join(', ') : 'unavailable';
}

/**
 * Format one stable block describing the browser that is about to write the
 * committed images. `platformFonts` is null when the CDP probe failed; that is
 * reported as "unavailable" instead of failing the capture.
 */
export function formatCaptureEnvironment({
  chromeVersion,
  platform,
  arch,
  viewport,
  locale,
  timezone,
  platformFonts,
  flags,
} = {}) {
  const flagText = Array.isArray(flags) && flags.length > 0 ? flags.join(' ') : 'none';
  return [
    'screenshots: capture environment',
    `  chrome: ${nonEmpty(chromeVersion)}`,
    `  platform: ${nonEmpty(platform)} ${nonEmpty(arch)}`,
    `  viewport: ${viewportText(viewport)}`,
    `  locale: ${nonEmpty(locale)}, timezone: ${nonEmpty(timezone)}`,
    `  platform fonts: ${platformFontsText(platformFonts)}`,
    `  flags: ${flagText}`,
  ].join('\n');
}
