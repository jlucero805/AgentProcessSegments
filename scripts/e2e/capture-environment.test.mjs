import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CAPTURE_BROWSER_ARGS,
  chromeDownloadUrl,
  chromeInstallCommand,
  compareCaptureFingerprints,
  createCaptureFingerprint,
  describeEnvironmentMismatches,
  formatCaptureEnvironment,
  parseCaptureEnvironmentRecord,
  serializeCaptureEnvironmentRecord,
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

const approvedRecord = {
  schemaVersion: 1,
  recordedAt: '2026-12-11',
  chromeVersion: '159.0.8154.59',
  platform: 'linux',
  arch: 'x64',
  viewport: { width: 1440, height: 950, deviceScaleFactor: 2 },
  locale: 'en_US.UTF-8',
  timezone: 'UTC',
  fonts: ['DejaVu Sans'],
  flags: [...CAPTURE_BROWSER_ARGS],
  informational: {
    osRelease: 'ubuntu-26.04',
    fontPackages: ['fonts-dejavu-core 2.37-8build1', 'fonts-dejavu-mono 2.37-8build1'],
    puppeteerVersion: '26.0.0',
  },
};

function captureValues(overrides = {}) {
  return {
    chromeVersion: 'Chrome/159.0.8154.59',
    platform: 'linux',
    arch: 'x64',
    viewport: { width: 1440, height: 950, deviceScaleFactor: 2 },
    locale: 'en_US.UTF-8',
    timezone: 'UTC',
    platformFonts: ['DejaVu Sans', 'DejaVu Sans'],
    flags: [...CAPTURE_BROWSER_ARGS],
    osRelease: 'ubuntu-26.04',
    fontPackages: ['fonts-dejavu-mono 2.37-8build1', 'fonts-dejavu-core 2.37-8build1'],
    puppeteerVersion: '26.0.0',
    ...overrides,
  };
}

test('createCaptureFingerprint normalizes the browser, fonts, and viewport', () => {
  const fingerprint = createCaptureFingerprint({
    ...captureValues(),
    chromeVersion: 'HeadlessChrome/159.0.8154.59',
    platformFonts: ['DejaVu Sans Mono', 'DejaVu Sans', 'DejaVu Sans'],
    recordedAt: '2026-12-11',
    hostName: 'should-not-ride-along',
    homeDir: '/root/should-not-ride-along',
  });

  assert.equal(fingerprint.schemaVersion, 1);
  assert.equal(fingerprint.recordedAt, '2026-12-11');
  assert.equal(fingerprint.chromeVersion, '159.0.8154.59');
  assert.deepEqual(fingerprint.fonts, ['DejaVu Sans', 'DejaVu Sans Mono']);
  assert.deepEqual(fingerprint.viewport, { width: 1440, height: 950, deviceScaleFactor: 2 });
  assert.deepEqual(fingerprint.informational.fontPackages, [
    'fonts-dejavu-core 2.37-8build1',
    'fonts-dejavu-mono 2.37-8build1',
  ]);
  assert.equal('hostName' in fingerprint, false);
  assert.equal('homeDir' in fingerprint, false);
  assert.equal(JSON.stringify(fingerprint).includes('/root'), false);
});

test('createCaptureFingerprint keeps an unavailable font probe visible', () => {
  const fingerprint = createCaptureFingerprint(captureValues({ platformFonts: null }));
  assert.equal(fingerprint.fonts, null);
});

test('a matching fingerprint has no mismatches', () => {
  const fingerprint = createCaptureFingerprint(captureValues());
  assert.deepEqual(compareCaptureFingerprints(approvedRecord, fingerprint), []);
});

test('informational fields never fail the match', () => {
  const fingerprint = createCaptureFingerprint(
    captureValues({ osRelease: 'debian-13', fontPackages: [], puppeteerVersion: '27.0.0' }),
  );
  assert.deepEqual(compareCaptureFingerprints(approvedRecord, fingerprint), []);
});

test('every matched field reports its expected and actual value', () => {
  const cases = [
    ['chrome version', { chromeVersion: 'Chrome/158.0.8127.91' }, '159.0.8154.59', '158.0.8127.91'],
    ['platform', { platform: 'darwin' }, 'linux', 'darwin'],
    ['architecture', { arch: 'arm64' }, 'x64', 'arm64'],
    ['viewport width', { viewport: { width: 1280, height: 950, deviceScaleFactor: 2 } }, '1440', '1280'],
    ['viewport height', { viewport: { width: 1440, height: 900, deviceScaleFactor: 2 } }, '950', '900'],
    ['device scale factor', { viewport: { width: 1440, height: 950, deviceScaleFactor: 1 } }, '2', '1'],
    ['locale', { locale: 'C.UTF-8' }, 'en_US.UTF-8', 'C.UTF-8'],
    ['timezone', { timezone: 'Europe/Madrid' }, 'UTC', 'Europe/Madrid'],
    ['platform fonts', { platformFonts: ['Inter', 'DejaVu Sans'] }, 'DejaVu Sans', 'DejaVu Sans, Inter'],
    ['flags', { flags: ['--disable-gpu', '--no-sandbox'] }, approvedRecord.flags.join(' '), '--disable-gpu --no-sandbox'],
  ];

  for (const [field, overrides, expected, actual] of cases) {
    const mismatches = compareCaptureFingerprints(
      approvedRecord,
      createCaptureFingerprint(captureValues(overrides)),
    );
    assert.equal(mismatches.length, 1, field);
    assert.deepEqual(mismatches[0], { field, expected, actual });
  }
});

test('an unavailable font probe is a mismatch, never a pass', () => {
  const mismatches = compareCaptureFingerprints(
    approvedRecord,
    createCaptureFingerprint(captureValues({ platformFonts: null })),
  );
  assert.deepEqual(mismatches, [
    { field: 'platform fonts', expected: 'DejaVu Sans', actual: 'unavailable' },
  ]);
});

test('describeEnvironmentMismatches names the fields, the pin, and both deliberate paths', () => {
  const fingerprint = createCaptureFingerprint(
    captureValues({ chromeVersion: 'Chrome/158.0.8127.91' }),
  );
  const mismatches = compareCaptureFingerprints(approvedRecord, fingerprint);
  const text = describeEnvironmentMismatches({ approved: approvedRecord, mismatches }).join('\n');

  assert.match(text, /capture environment does not match scripts\/e2e\/capture-environment\.json/);
  assert.match(text, /chrome version: expected 159\.0\.8154\.59, actual 158\.0\.8127\.91/);
  assert.match(text, /install the pinned browser: npx puppeteer browsers install chrome@159\.0\.8154\.59/);
  assert.match(text, /pinned download: https:\/\/storage\.googleapis\.com\/chrome-for-testing-public\/159\.0\.8154\.59\/linux64\/chrome-linux64\.zip/);
  assert.match(text, /required Linux fonts: fonts-dejavu-core 2\.37-8build1, fonts-dejavu-mono 2\.37-8build1/);
  assert.match(text, /APS_SCREENSHOT_CHROME_PATH/);
  assert.match(text, /nothing was captured or published/);
  assert.match(text, /node scripts\/screenshots\.mjs --accept-environment-change/);
});

test('the install command and download URL follow the approved build', () => {
  assert.equal(
    chromeInstallCommand(approvedRecord.chromeVersion),
    'npx puppeteer browsers install chrome@159.0.8154.59',
  );
  assert.equal(chromeInstallCommand(), 'npx puppeteer browsers install chrome');
  assert.equal(
    chromeDownloadUrl(approvedRecord.chromeVersion, 'linux', 'x64'),
    'https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/linux64/chrome-linux64.zip',
  );
  assert.equal(chromeDownloadUrl(approvedRecord.chromeVersion, 'plan9', 'vax'), null);
});

test('the committed record parses and round-trips byte-for-byte', () => {
  const file = fileURLToPath(new URL('./capture-environment.json', import.meta.url));
  const text = readFileSync(file, 'utf8');
  const record = parseCaptureEnvironmentRecord(text);

  assert.equal(record.chromeVersion, '159.0.8154.59');
  // The bundled SPA webfont is what renders UI text; the host DejaVu families
  // only reach the terminal's monospace fallback.
  assert.deepEqual(record.fonts, ['Inter Variable']);
  assert.deepEqual(record.flags, [...CAPTURE_BROWSER_ARGS]);
  assert.match(record.informational.osRelease, /-26\.04$|^ubuntu-/);
  assert.equal(record.informational.fontPackages.length > 0, true);
  assert.equal(serializeCaptureEnvironmentRecord(record), text);
});

test('the committed record contains no host path and only the allowed keys', () => {
  const text = readFileSync(
    fileURLToPath(new URL('./capture-environment.json', import.meta.url)),
    'utf8',
  );
  const record = JSON.parse(text);
  const values = [];
  const walk = (value) => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(record);

  for (const value of values) {
    assert.equal(value.includes('/'), false, `record value has a path: ${value}`);
    assert.equal(value.includes('\\'), false, `record value has a path: ${value}`);
    assert.doesNotMatch(value, /@/, `record value looks like an account: ${value}`);
  }
  assert.deepEqual(Object.keys(record).sort(), [
    'arch',
    'chromeVersion',
    'flags',
    'fonts',
    'informational',
    'locale',
    'platform',
    'recordedAt',
    'schemaVersion',
    'timezone',
    'viewport',
  ]);
});

test('the record parser rejects paths, unknown keys, and broken shapes', () => {
  const base = structuredClone(approvedRecord);
  const cases = [
    ['absolute path in a value', { ...base, timezone: '/etc/localtime' }],
    ['unknown top-level key', { ...base, hostName: 'build-host' }],
    ['unknown informational key', { ...base, informational: { ...base.informational, cwd: '/repo' } }],
    ['path in an informational value', { ...base, informational: { ...base.informational, osRelease: '/etc/os-release' } }],
    ['wrong schema version', { ...base, schemaVersion: 2 }],
    ['bad chrome version', { ...base, chromeVersion: 'Chrome/159' }],
    ['empty font list', { ...base, fonts: [] }],
    ['repeated font', { ...base, fonts: ['DejaVu Sans', 'DejaVu Sans'] }],
    ['zero viewport', { ...base, viewport: { ...base.viewport, width: 0 } }],
    ['missing flags', { ...base, flags: [] }],
    ['missing platform', { ...base, platform: '' }],
    ['missing informational', { ...base, informational: undefined }],
  ];

  for (const [label, record] of cases) {
    assert.throws(() => serializeCaptureEnvironmentRecord(record), /./, label);
  }
  assert.throws(() => parseCaptureEnvironmentRecord('{'), /not valid JSON/);
  assert.throws(() => serializeCaptureEnvironmentRecord(createCaptureFingerprint({})), /./);
});
