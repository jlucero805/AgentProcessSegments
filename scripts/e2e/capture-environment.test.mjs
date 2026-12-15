import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CAPTURE_BROWSER_ARGS,
  CHROME_VERIFIED_INSTALL_COMMAND,
  CHROME_WARM_CACHE_VERIFY_COMMAND,
  chromeDownloadUrl,
  chromeInstallCommand,
  compareCaptureFingerprints,
  createCaptureFingerprint,
  describeEnvironmentMismatches,
  formatAcceptEnvironmentCommand,
  formatCaptureEnvironment,
  mergePlatformFonts,
  parseCaptureEnvironmentRecord,
  platformFontRefusal,
  resolveChromeArchivePin,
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

test('formatCaptureEnvironment reports unavailable fonts as unavailable', () => {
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

test('platformFontRefusal refuses an unavailable probe and explains nothing was published', () => {
  const refusal = platformFontRefusal(null);

  assert.equal(refusal.refused, true);
  const text = refusal.lines.join('\n');
  assert.match(text, /platform-font probe failed/);
  assert.match(text, /fix the font probe \(or install the pinned fonts\)/);
  assert.match(text, /nothing was captured or published/);
  assert.deepEqual(platformFontRefusal(['DejaVu Sans']), { refused: false, lines: [] });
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

const ARCHIVE = {
  revision: '1739869',
  sha256: '90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423',
};

const approvedRecord = {
  schemaVersion: 2,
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
    fontPackages: [],
    puppeteerVersion: '26.0.0',
    chromeArchive: ARCHIVE,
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
    fontPackages: ['fonts-dejavu-core 2.37-8build1'],
    puppeteerVersion: '26.0.0',
    chromeArchive: { ...ARCHIVE },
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

  assert.equal(fingerprint.schemaVersion, 2);
  assert.equal(fingerprint.recordedAt, '2026-12-11');
  assert.equal(fingerprint.chromeVersion, '159.0.8154.59');
  assert.deepEqual(fingerprint.informational.chromeArchive, ARCHIVE);
  assert.deepEqual(fingerprint.fonts, ['DejaVu Sans', 'DejaVu Sans Mono']);
  assert.deepEqual(fingerprint.viewport, { width: 1440, height: 950, deviceScaleFactor: 2 });
  assert.deepEqual(fingerprint.informational.fontPackages, ['fonts-dejavu-core 2.37-8build1']);
  assert.equal('hostName' in fingerprint, false);
  assert.equal('homeDir' in fingerprint, false);
  assert.equal(JSON.stringify(fingerprint).includes('/root'), false);
});

test('createCaptureFingerprint keeps an unavailable font probe visible', () => {
  const fingerprint = createCaptureFingerprint(captureValues({ platformFonts: null }));
  assert.equal(fingerprint.fonts, null);
});

test('mergePlatformFonts unions every route and deduplicates the families', () => {
  assert.deepEqual(
    mergePlatformFonts([
      ['DejaVu Sans Mono', 'Inter Variable'],
      ['Inter Variable'],
      ['DejaVu Sans', 'DejaVu Sans Mono', ''],
      [],
    ]),
    ['DejaVu Sans', 'DejaVu Sans Mono', 'Inter Variable'],
  );
});

test('mergePlatformFonts tolerates missing samples from text-free routes', () => {
  assert.deepEqual(mergePlatformFonts([[], ['Inter Variable'], []]), ['Inter Variable']);
});

test('mergePlatformFonts treats any unavailable route as an unavailable probe', () => {
  assert.equal(mergePlatformFonts([['Inter Variable'], null]), null);
  assert.equal(mergePlatformFonts([['Inter Variable'], undefined]), null);
});

test('mergePlatformFonts returns null when no route reported a family', () => {
  assert.equal(mergePlatformFonts([]), null);
  assert.equal(mergePlatformFonts([[], []]), null);
});

test('a matching fingerprint has no mismatches', () => {
  const fingerprint = createCaptureFingerprint(captureValues());
  assert.deepEqual(compareCaptureFingerprints(approvedRecord, fingerprint), []);
});

test('informational fields never fail the match', () => {
  const fingerprint = createCaptureFingerprint(
    captureValues({
      osRelease: 'debian-13',
      fontPackages: [],
      puppeteerVersion: '27.0.0',
      chromeArchive: {
        revision: '9999999',
        sha256: '0000000000000000000000000000000000000000000000000000000000000000',
      },
    }),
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
  assert.match(text, /pinned archive revision: 1739869/);
  assert.match(text, new RegExp(`pinned archive sha256: ${ARCHIVE.sha256}`));
  assert.match(
    text,
    /install with the recorded archive verified: node scripts\/e2e\/install-capture-chrome\.mjs/,
  );
  assert.ok(
    text.split('\n').includes(
      `  re-check the archive on a warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`,
    ),
  );
  assert.match(text, /verify the download: sha256sum <archive>/);
  assert.match(text, /host font packages: none \(all captured glyphs are bundled\)/);
  assert.match(text, /APS_SCREENSHOT_CHROME_PATH/);
  assert.match(text, /nothing was captured or published/);
  assert.match(
    text,
    /^ {4}node scripts\/screenshots\.mjs --accept-environment-change --chrome-archive-revision=<digits> --chrome-archive-sha256=<64 lowercase hex>$/m,
  );
});

test('the warm-cache hint is omitted when the record has no archive hash', () => {
  const noArchive = {
    ...approvedRecord,
    informational: { ...approvedRecord.informational, chromeArchive: undefined },
  };
  const text = describeEnvironmentMismatches({
    approved: noArchive,
    mismatches: [{ field: 'chrome version', expected: '159.0.8154.59', actual: '158.0.8127.91' }],
  }).join('\n');

  assert.doesNotMatch(text, /re-check the archive on a warm cache/);
  assert.doesNotMatch(text, /install-capture-chrome\.mjs/);
});

function refusalFor(overrides) {
  const fingerprint = createCaptureFingerprint(captureValues(overrides));
  const mismatches = compareCaptureFingerprints(approvedRecord, fingerprint);
  return {
    fields: mismatches.map((mismatch) => mismatch.field),
    text: describeEnvironmentMismatches({ approved: approvedRecord, mismatches }).join('\n'),
  };
}

function acceptHint(text) {
  const hint = text
    .split('\n')
    .find((line) => line.includes('--accept-environment-change'));
  assert.ok(hint, 'the refusal must suggest an accept command');
  return hint.trim();
}

test('the shared accept command carries the archive flags only on request', () => {
  const plain = 'node scripts/screenshots.mjs --accept-environment-change';
  assert.equal(formatAcceptEnvironmentCommand(), plain);
  assert.equal(formatAcceptEnvironmentCommand({ archiveFlags: false }), plain);
  assert.equal(
    formatAcceptEnvironmentCommand({ archiveFlags: true }),
    `${plain} --chrome-archive-revision=<digits> --chrome-archive-sha256=<64 lowercase hex>`,
  );
});

test('the accept hint adds both archive flags only when the build identity changed', () => {
  const plainHint = 'node scripts/screenshots.mjs --accept-environment-change';
  const buildCases = [
    [
      'version',
      { chromeVersion: 'Chrome/158.0.8127.91' },
      ['chrome version'],
    ],
    ['platform', { platform: 'darwin' }, ['platform']],
    ['architecture', { arch: 'arm64' }, ['architecture']],
    [
      'version and viewport',
      {
        chromeVersion: 'Chrome/158.0.8127.91',
        viewport: { width: 1280, height: 950, deviceScaleFactor: 2 },
      },
      ['chrome version', 'viewport width'],
    ],
  ];

  for (const [label, overrides, expectedFields] of buildCases) {
    const { fields, text } = refusalFor(overrides);
    assert.deepEqual(fields, expectedFields, `${label} must be the only build change`);
    assert.equal(
      acceptHint(text),
      `${plainHint} --chrome-archive-revision=<digits> --chrome-archive-sha256=<64 lowercase hex>`,
      `${label} must print a runnable accept command`,
    );
    // The hint must ask for the new build's values, never reprint the pin being replaced.
    assert.doesNotMatch(acceptHint(text), /1739869/);
    assert.doesNotMatch(acceptHint(text), new RegExp(ARCHIVE.sha256));
  }

  const viewportOnly = refusalFor({ viewport: { width: 1280, height: 950, deviceScaleFactor: 2 } });
  assert.deepEqual(viewportOnly.fields, ['viewport width']);
  assert.equal(acceptHint(viewportOnly.text), plainHint);
  assert.doesNotMatch(viewportOnly.text, /--chrome-archive-revision/);
  assert.doesNotMatch(viewportOnly.text, /--chrome-archive-sha256/);

  const localeOnly = refusalFor({ locale: 'C.UTF-8' });
  assert.deepEqual(localeOnly.fields, ['locale']);
  assert.equal(acceptHint(localeOnly.text), plainHint);
});

test('the install command and download URL follow the approved build', () => {
  assert.equal(
    chromeInstallCommand(approvedRecord.chromeVersion),
    'npx puppeteer browsers install chrome@159.0.8154.59',
  );
  assert.equal(chromeInstallCommand(), 'npx puppeteer browsers install chrome');
  assert.equal(
    CHROME_VERIFIED_INSTALL_COMMAND,
    'node scripts/e2e/install-capture-chrome.mjs',
  );
  assert.equal(
    CHROME_WARM_CACHE_VERIFY_COMMAND,
    `${CHROME_VERIFIED_INSTALL_COMMAND} --verify`,
  );
  assert.equal(chromeDownloadUrl(approvedRecord.chromeVersion, 'plan9', 'vax'), null);
});

test('the download URL maps every supported platform to its Chrome for Testing folder', () => {
  const base = 'https://storage.googleapis.com/chrome-for-testing-public';
  const platforms = [
    ['linux', 'x64', 'linux64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'x64', 'mac-x64'],
    ['darwin', 'arm64', 'mac-arm64'],
    ['win32', 'x64', 'win64'],
  ];
  for (const [platform, arch, folder] of platforms) {
    assert.equal(
      chromeDownloadUrl(approvedRecord.chromeVersion, platform, arch),
      `${base}/${approvedRecord.chromeVersion}/${folder}/chrome-${folder}.zip`,
      `${platform}-${arch} must map to the ${folder} archive`,
    );
  }
});

test('resolveChromeArchivePin carries the approved pin only for the same build', () => {
  assert.deepEqual(
    resolveChromeArchivePin({
      approved: approvedRecord,
      chromeVersion: 'HeadlessChrome/159.0.8154.59',
      platform: 'linux',
      arch: 'x64',
    }),
    { ok: true, archive: ARCHIVE },
  );

  const replacement = {
    revision: '1800000',
    sha256: '1111111111111111111111111111111111111111111111111111111111111111',
  };
  assert.deepEqual(
    resolveChromeArchivePin({
      approved: approvedRecord,
      chromeVersion: '159.0.8154.59',
      platform: 'linux',
      arch: 'x64',
      revision: replacement.revision,
      sha256: replacement.sha256,
    }),
    { ok: true, archive: replacement },
  );
});

test('a new build needs both archive flags and its own checksum', () => {
  const missing = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '160.0.9000.1',
    platform: 'linux',
    arch: 'x64',
  });
  assert.equal(missing.ok, false);
  const missingText = missing.lines.join('\n');
  assert.match(missingText, /new pinned build/);
  assert.match(missingText, /--chrome-archive-revision/);
  assert.match(missingText, /--chrome-archive-sha256/);
  assert.match(missingText, /known-good-versions-with-downloads\.json/);
  assert.match(missingText, /sha256sum/);
  assert.match(
    missingText,
    /chrome-for-testing-public\/160\.0\.9000\.1\/linux64\/chrome-linux64\.zip/,
  );

  const oneFlag = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '160.0.9000.1',
    platform: 'linux',
    arch: 'x64',
    revision: '1800000',
  });
  assert.equal(oneFlag.ok, false);
  assert.match(oneFlag.lines.join('\n'), /must be given together/);

  const reused = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '160.0.9000.1',
    platform: 'linux',
    arch: 'x64',
    revision: '1800000',
    sha256: ARCHIVE.sha256,
  });
  assert.equal(reused.ok, false);
  assert.match(reused.lines.join('\n'), /cannot reuse the approved archive sha256/);
});

test('a new arm64 Linux build records its own archive pin', () => {
  const arm64Archive = {
    revision: '1800000',
    sha256: '2222222222222222222222222222222222222222222222222222222222222222',
  };
  const missing = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '160.0.9000.1',
    platform: 'linux',
    arch: 'arm64',
  });
  assert.equal(missing.ok, false);
  assert.match(
    missing.lines.join('\n'),
    /chrome-for-testing-public\/160\.0\.9000\.1\/linux-arm64\/chrome-linux-arm64\.zip/,
  );

  assert.deepEqual(
    resolveChromeArchivePin({
      approved: approvedRecord,
      chromeVersion: '160.0.9000.1',
      platform: 'linux',
      arch: 'arm64',
      revision: arm64Archive.revision,
      sha256: arm64Archive.sha256,
    }),
    { ok: true, archive: arm64Archive },
  );
});

test('resolveChromeArchivePin rejects malformed flags and unsupported platforms', () => {
  const badRevision = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '159.0.8154.59',
    platform: 'linux',
    arch: 'x64',
    revision: 'r1739869',
    sha256: ARCHIVE.sha256,
  });
  assert.equal(badRevision.ok, false);
  assert.match(badRevision.lines.join('\n'), /--chrome-archive-revision must match/);

  const badSha = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '159.0.8154.59',
    platform: 'linux',
    arch: 'x64',
    revision: ARCHIVE.revision,
    sha256: 'not-a-checksum',
  });
  assert.equal(badSha.ok, false);
  assert.match(badSha.lines.join('\n'), /--chrome-archive-sha256 must match/);

  const unsupported = resolveChromeArchivePin({
    approved: approvedRecord,
    chromeVersion: '159.0.8154.59',
    platform: 'plan9',
    arch: 'vax',
    revision: ARCHIVE.revision,
    sha256: ARCHIVE.sha256,
  });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.lines.join('\n'), /no Chrome for Testing archive is known/);
});

test('the committed record parses and round-trips byte-for-byte', () => {
  const file = fileURLToPath(new URL('./capture-environment.json', import.meta.url));
  const text = readFileSync(file, 'utf8');
  const record = parseCaptureEnvironmentRecord(text);

  assert.equal(record.schemaVersion, 2);
  assert.equal(record.chromeVersion, '159.0.8154.59');
  assert.deepEqual(record.informational.chromeArchive, ARCHIVE);
  // The probe reports every family used by any captured route. Every entry must
  // be one of the bundled faces; a host fallback means the capture would not
  // reproduce on a clean host.
  assert.deepEqual(record.fonts, [
    'Inter Variable',
    'JetBrains Mono',
    'Noto Sans Math',
    'Noto Sans Symbols 2',
  ]);
  assert.deepEqual(record.flags, [...CAPTURE_BROWSER_ARGS]);
  assert.match(record.informational.osRelease, /-26\.04$|^ubuntu-/);
  assert.deepEqual(record.informational.fontPackages, []);
  assert.equal(
    chromeDownloadUrl(record.chromeVersion, record.platform, record.arch),
    'https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/linux64/chrome-linux64.zip',
  );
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
    ['wrong schema version', { ...base, schemaVersion: 1 }],
    ['bad chrome version', { ...base, chromeVersion: 'Chrome/159' }],
    ['empty font list', { ...base, fonts: [] }],
    ['repeated font', { ...base, fonts: ['DejaVu Sans', 'DejaVu Sans'] }],
    ['zero viewport', { ...base, viewport: { ...base.viewport, width: 0 } }],
    ['missing flags', { ...base, flags: [] }],
    ['missing platform', { ...base, platform: '' }],
    ['missing informational', { ...base, informational: undefined }],
    [
      'missing chrome archive',
      { ...base, informational: { ...base.informational, chromeArchive: undefined } },
    ],
    [
      'unknown chrome archive key',
      {
        ...base,
        informational: {
          ...base.informational,
          chromeArchive: { ...ARCHIVE, url: 'https://example.test/chrome.zip' },
        },
      },
    ],
    [
      'non-digit revision',
      {
        ...base,
        informational: {
          ...base.informational,
          chromeArchive: { ...ARCHIVE, revision: 'r1739869' },
        },
      },
    ],
    [
      'short sha256',
      {
        ...base,
        informational: {
          ...base.informational,
          chromeArchive: { ...ARCHIVE, sha256: '90a50ae5' },
        },
      },
    ],
    [
      'uppercase sha256',
      {
        ...base,
        informational: {
          ...base.informational,
          chromeArchive: { ...ARCHIVE, sha256: ARCHIVE.sha256.toUpperCase() },
        },
      },
    ],
    [
      'non-object chrome archive',
      { ...base, informational: { ...base.informational, chromeArchive: ARCHIVE.sha256 } },
    ],
  ];

  for (const [label, record] of cases) {
    assert.throws(() => serializeCaptureEnvironmentRecord(record), /./, label);
  }
  assert.throws(() => parseCaptureEnvironmentRecord('{'), /not valid JSON/);
  assert.throws(() => serializeCaptureEnvironmentRecord(createCaptureFingerprint({})), /./);
});
