import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPTURE_BROWSER_ARGS,
  formatCaptureEnvironment,
} from './capture-environment.mjs';

test('capture browser args are frozen and stay at the pinned launch values', () => {
  assert.deepEqual([...CAPTURE_BROWSER_ARGS], [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--lang=en-US',
  ]);
  assert.equal(Object.isFrozen(CAPTURE_BROWSER_ARGS), true);
});

test('formatCaptureEnvironment prints the exact browser, platform, and font context', () => {
  const text = formatCaptureEnvironment({
    chromeVersion: 'HeadlessChrome/158.0.8127.91',
    platform: 'linux',
    arch: 'x64',
    viewport: { width: 1440, height: 950, deviceScaleFactor: 2 },
    locale: 'en_US.UTF-8',
    timezone: 'UTC',
    platformFonts: ['DejaVu Sans Mono', 'DejaVu Sans', 'DejaVu Sans'],
    flags: CAPTURE_BROWSER_ARGS,
  });

  assert.match(text, /^screenshots: capture environment$/m);
  assert.match(text, /^ {2}chrome: HeadlessChrome\/158\.0\.8127\.91$/m);
  assert.match(text, /^ {2}platform: linux x64$/m);
  assert.match(text, /^ {2}viewport: 1440x950 @ 2x$/m);
  assert.match(text, /^ {2}locale: en_US\.UTF-8, timezone: UTC$/m);
  assert.match(text, /^ {2}platform fonts: DejaVu Sans, DejaVu Sans Mono$/m);
  assert.match(text, /^ {2}flags: --no-sandbox --disable-dev-shm-usage --disable-gpu --lang=en-US$/m);
  assert.equal(text.match(/DejaVu Sans/g)?.length, 2, 'the font list is deduplicated');
});

test('formatCaptureEnvironment reports unavailable fonts without failing', () => {
  const text = formatCaptureEnvironment({
    chromeVersion: 'HeadlessChrome/158.0.8127.91',
    platform: 'linux',
    arch: 'x64',
    viewport: { width: 1440, height: 950, deviceScaleFactor: 2 },
    locale: 'en_US.UTF-8',
    timezone: 'UTC',
    platformFonts: null,
    flags: CAPTURE_BROWSER_ARGS,
  });

  assert.match(text, /^ {2}platform fonts: unavailable$/m);
});

test('formatCaptureEnvironment tolerates missing fields', () => {
  const text = formatCaptureEnvironment();

  assert.match(text, /^ {2}chrome: unknown$/m);
  assert.match(text, /^ {2}platform: unknown unknown$/m);
  assert.match(text, /^ {2}viewport: unknown$/m);
  assert.match(text, /^ {2}locale: unknown, timezone: unknown$/m);
  assert.match(text, /^ {2}platform fonts: unavailable$/m);
  assert.match(text, /^ {2}flags: none$/m);
});
