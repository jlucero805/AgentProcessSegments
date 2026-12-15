// Capture-environment reporting and fingerprint matching for
// scripts/screenshots.mjs.
//
// The committed images are rendered by a real Chromium, so the browser build,
// host OS, and installed fonts can change pixels even when the fixture clock and
// locale are pinned. Every capture probes the visible text of every captured
// route, prints that environment block before the first shot, compares it with
// the approved record in scripts/e2e/capture-environment.json, and refuses to
// publish on a mismatch unless the operator deliberately accepts the change.
// This module stays pure
// so its tests need no browser, Chrome, or built SPA.
export const CAPTURE_BROWSER_ARGS = Object.freeze([
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--lang=en-US',
]);

// Bump only with a deliberate schema change: an unreadable record must fail the
// capture instead of being silently replaced by a newer shape.
export const CAPTURE_ENVIRONMENT_RECORD_VERSION = 2;
export const CAPTURE_ENVIRONMENT_FILE_LABEL = 'scripts/e2e/capture-environment.json';
// The pinned record is the only place the archive checksum lives, so the
// verified install path reads it instead of repeating the hash on a command line.
export const CHROME_VERIFIED_INSTALL_COMMAND = 'node scripts/e2e/install-capture-chrome.mjs';
// A warm Puppeteer cache makes install() return before it reads the archive, so
// the opt-in proof downloads into a throwaway cache and re-hashes the bytes.
export const CHROME_WARM_CACHE_VERIFY_COMMAND = `${CHROME_VERIFIED_INSTALL_COMMAND} --verify`;

// The placeholders an operator fills in when adopting a new Chrome build. Both
// checks share one copy so the archive-requirement block and the suggested
// accept command cannot drift apart.
export const CHROME_ARCHIVE_REVISION_FLAG = '--chrome-archive-revision=<digits>';
export const CHROME_ARCHIVE_SHA256_FLAG = '--chrome-archive-sha256=<64 lowercase hex>';

/**
 * The one suggested accept command, shared by the mismatch refusal and the
 * missing-record hint so both name the same runnable line. A missing record
 * always needs the archive flags: it has no pin to inherit, so the bootstrap
 * run supplies the new build's revision and checksum.
 */
export function formatAcceptEnvironmentCommand({ archiveFlags = false } = {}) {
  const command = ['node scripts/screenshots.mjs', '--accept-environment-change'];
  if (archiveFlags) command.push(CHROME_ARCHIVE_REVISION_FLAG, CHROME_ARCHIVE_SHA256_FLAG);
  return command.join(' ');
}

const RECORD_KEYS = Object.freeze([
  'schemaVersion',
  'recordedAt',
  'chromeVersion',
  'platform',
  'arch',
  'viewport',
  'locale',
  'timezone',
  'fonts',
  'flags',
  'informational',
]);
const INFORMATIONAL_KEYS = Object.freeze([
  'osRelease',
  'fontPackages',
  'puppeteerVersion',
  'chromeArchive',
]);
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/;
const CHROME_VERSION_TEXT = /^\d+\.\d+\.\d+\.\d+$/;
const CHROME_REVISION_TEXT = /^\d+$/;
const CHROME_SHA256_TEXT = /^[0-9a-f]{64}$/;
const KNOWN_GOOD_VERSIONS_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json';
// Chrome for Testing download folder ids, keyed by Node's platform-arch. The id
// is also the archive name (chrome-<id>.zip). arm64 Linux has used its own
// folder since build 153.0.8001.0.
const CHROME_PLATFORMS = Object.freeze({
  'linux-x64': 'linux64',
  'linux-arm64': 'linux-arm64',
  'darwin-x64': 'mac-x64',
  'darwin-arm64': 'mac-arm64',
  'win32-x64': 'win64',
});

// The matched fields and their labels. Order is the printed order, from the
// build down to the launch flags, so a refusal reads like a checklist.
const FINGERPRINT_FIELDS = Object.freeze([
  { label: 'chrome version', read: (record) => record.chromeVersion },
  { label: 'platform', read: (record) => record.platform },
  { label: 'architecture', read: (record) => record.arch },
  { label: 'viewport width', read: (record) => record.viewport.width },
  { label: 'viewport height', read: (record) => record.viewport.height },
  { label: 'device scale factor', read: (record) => record.viewport.deviceScaleFactor },
  { label: 'locale', read: (record) => record.locale },
  { label: 'timezone', read: (record) => record.timezone },
  { label: 'platform fonts', read: (record) => record.fonts },
  { label: 'flags', read: (record) => record.flags },
]);

// A changed row here changes which browser produces the pixels, so adopting it
// needs a fresh archive revision and checksum instead of the approved pin. Keep
// this set in step with the build rows of FINGERPRINT_FIELDS.
const BUILD_IDENTITY_FIELDS = Object.freeze(
  new Set(['chrome version', 'platform', 'architecture']),
);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function nonEmpty(value, fallback = 'unknown') {
  return isNonEmptyString(value) ? value.trim() : fallback;
}

function nonEmptyOrNull(value) {
  return isNonEmptyString(value) ? value.trim() : null;
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isNonEmptyString).map((item) => item.trim());
}

function fontList(value) {
  const fonts = [...new Set(stringList(value))].sort();
  return fonts.length > 0 ? fonts : null;
}

/**
 * Union the font families sampled from every captured route. An unavailable
 * sample poisons the whole result: a partial union would let an environment be
 * accepted without proving one of the captured pages.
 */
export function mergePlatformFonts(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const families = [];
  for (const sample of samples) {
    if (!Array.isArray(sample)) return null;
    families.push(...sample);
  }
  return fontList(families);
}

function normalizeChromeVersion(value) {
  if (!isNonEmptyString(value)) return 'unknown';
  return value.trim().replace(/^HeadlessChrome\//, '').replace(/^Chrome\//, '');
}

function normalizeChromeArchive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    revision: nonEmptyOrNull(value.revision),
    sha256: nonEmptyOrNull(value.sha256),
  };
}

function currentDate() {
  return new Date().toISOString().slice(0, 10);
}

function viewportText(viewport) {
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
    return 'unknown';
  }
  const scale = Number.isFinite(viewport.deviceScaleFactor) ? viewport.deviceScaleFactor : 1;
  return `${viewport.width}x${viewport.height} @ ${scale}x`;
}

function platformFontsText(platformFonts) {
  const fonts = fontList(platformFonts);
  return fonts === null ? 'unavailable' : fonts.join(', ');
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}

function rejectUnknownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${label} has unknown keys: ${unknown.join(', ')}`);
  }
}

function requireText(value, label, pattern) {
  if (!isNonEmptyString(value)) throw new Error(`${label} must be a non-empty string`);
  if (value.includes('/') || value.includes('\\')) {
    throw new Error(`${label} must not contain a path: ${value}`);
  }
  if (pattern && !pattern.test(value)) {
    throw new Error(`${label} must match ${pattern}: ${value}`);
  }
  return value;
}

/**
 * Validate one approved-environment record and return its canonical shape.
 * The record is committed, so a typo, an absolute host path, or an unknown key
 * must fail loudly instead of becoming part of the capture contract.
 */
function validateCaptureEnvironmentRecord(value) {
  const record = requireObject(value, 'the approved environment record');
  rejectUnknownKeys(record, RECORD_KEYS, 'the approved environment record');

  if (record.schemaVersion !== CAPTURE_ENVIRONMENT_RECORD_VERSION) {
    throw new Error(
      `the approved environment record must have schemaVersion ${CAPTURE_ENVIRONMENT_RECORD_VERSION}`,
    );
  }
  const recordedAt = requireText(record.recordedAt, 'recordedAt', DATE_TEXT);
  const chromeVersion = requireText(record.chromeVersion, 'chromeVersion', CHROME_VERSION_TEXT);
  const platform = requireText(record.platform, 'platform');
  const arch = requireText(record.arch, 'arch');
  const locale = requireText(record.locale, 'locale');
  const timezone = requireText(record.timezone, 'timezone');

  const viewport = requireObject(record.viewport, 'viewport');
  rejectUnknownKeys(viewport, ['width', 'height', 'deviceScaleFactor'], 'viewport');
  for (const key of ['width', 'height', 'deviceScaleFactor']) {
    if (!Number.isFinite(viewport[key]) || viewport[key] <= 0) {
      throw new Error(`viewport.${key} must be a positive number`);
    }
  }

  if (!Array.isArray(record.fonts) || record.fonts.length === 0) {
    throw new Error('fonts must list at least one platform font family');
  }
  const fonts = record.fonts.map((font, index) => requireText(font, `fonts[${index}]`)).sort();
  if (new Set(fonts).size !== fonts.length) throw new Error('fonts must not repeat a family');

  if (!Array.isArray(record.flags) || record.flags.length === 0) {
    throw new Error('flags must list at least one Chromium launch argument');
  }
  const flags = record.flags.map((flag, index) => requireText(flag, `flags[${index}]`));

  const informational = requireObject(record.informational, 'informational');
  rejectUnknownKeys(informational, INFORMATIONAL_KEYS, 'informational');
  const osRelease =
    informational.osRelease === undefined || informational.osRelease === null
      ? null
      : requireText(informational.osRelease, 'informational.osRelease');
  const fontPackages =
    informational.fontPackages === undefined
      ? []
      : informational.fontPackages.map((entry, index) =>
          requireText(entry, `informational.fontPackages[${index}]`),
        );
  const puppeteerVersion =
    informational.puppeteerVersion === undefined || informational.puppeteerVersion === null
      ? null
      : requireText(informational.puppeteerVersion, 'informational.puppeteerVersion');

  const chromeArchive = requireObject(
    informational.chromeArchive,
    'informational.chromeArchive',
  );
  rejectUnknownKeys(
    chromeArchive,
    ['revision', 'sha256'],
    'informational.chromeArchive',
  );
  const chromeArchiveRevision = requireText(
    chromeArchive.revision,
    'informational.chromeArchive.revision',
    CHROME_REVISION_TEXT,
  );
  const chromeArchiveSha256 = requireText(
    chromeArchive.sha256,
    'informational.chromeArchive.sha256',
    CHROME_SHA256_TEXT,
  );

  return {
    schemaVersion: CAPTURE_ENVIRONMENT_RECORD_VERSION,
    recordedAt,
    chromeVersion,
    platform,
    arch,
    viewport: {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
    },
    locale,
    timezone,
    fonts,
    flags,
    informational: {
      osRelease,
      fontPackages,
      puppeteerVersion,
      chromeArchive: { revision: chromeArchiveRevision, sha256: chromeArchiveSha256 },
    },
  };
}

/** Parse the committed JSON. Invalid JSON, unknown keys, or host paths throw. */
export function parseCaptureEnvironmentRecord(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the approved environment record is not valid JSON: ${error.message}`, {
      cause: error,
    });
  }
  return validateCaptureEnvironmentRecord(parsed);
}

/** Serialize a record with a fixed key order so an accept run is byte-stable. */
export function serializeCaptureEnvironmentRecord(record) {
  const canonical = validateCaptureEnvironmentRecord(record);
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/**
 * Build the fingerprint for the browser that is about to capture. Only the
 * matched fields and the informational ones are copied, so a host name, home
 * directory, or other stray input cannot ride along into the record.
 */
export function createCaptureFingerprint(values = {}) {
  const viewport = values.viewport ?? {};
  const informational = values.informational ?? {};
  return {
    schemaVersion: CAPTURE_ENVIRONMENT_RECORD_VERSION,
    recordedAt: DATE_TEXT.test(values.recordedAt ?? '') ? values.recordedAt : currentDate(),
    chromeVersion: normalizeChromeVersion(values.chromeVersion),
    platform: nonEmpty(values.platform),
    arch: nonEmpty(values.arch),
    viewport: {
      width: Number.isFinite(viewport.width) ? viewport.width : 0,
      height: Number.isFinite(viewport.height) ? viewport.height : 0,
      deviceScaleFactor: Number.isFinite(viewport.deviceScaleFactor)
        ? viewport.deviceScaleFactor
        : 0,
    },
    locale: nonEmpty(values.locale),
    timezone: nonEmpty(values.timezone),
    fonts: fontList(values.fonts ?? values.platformFonts),
    flags: stringList(values.flags),
    informational: {
      osRelease: nonEmptyOrNull(informational.osRelease ?? values.osRelease),
      fontPackages: stringList(informational.fontPackages ?? values.fontPackages).sort(),
      puppeteerVersion: nonEmptyOrNull(informational.puppeteerVersion ?? values.puppeteerVersion),
      chromeArchive: normalizeChromeArchive(
        informational.chromeArchive ?? values.chromeArchive,
      ),
    },
  };
}

function displayValue(field, value) {
  if (field === 'platform fonts') return platformFontsText(value);
  if (field === 'flags') return Array.isArray(value) && value.length > 0 ? value.join(' ') : 'none';
  return String(value);
}

/**
 * Compare one approved record with the browser that is about to capture.
 * Informational fields (OS release, font package versions, Puppeteer version,
 * and the pinned archive revision/checksum) are reported but never matched,
 * because only the family names and the browser build decide the pixels.
 */
export function compareCaptureFingerprints(approved, actual) {
  const mismatches = [];
  for (const { label, read } of FINGERPRINT_FIELDS) {
    const expected = displayValue(label, read(approved));
    const found = displayValue(label, read(actual));
    if (expected !== found) mismatches.push({ field: label, expected, actual: found });
  }
  return mismatches;
}

/** The exact install command for one Chrome for Testing build. */
export function chromeInstallCommand(chromeVersion) {
  return isNonEmptyString(chromeVersion)
    ? `npx puppeteer browsers install chrome@${chromeVersion.trim()}`
    : 'npx puppeteer browsers install chrome';
}

/** The official Chrome for Testing archive for one build and platform, if known. */
export function chromeDownloadUrl(chromeVersion, platform, arch) {
  const platformId = CHROME_PLATFORMS[`${platform}-${arch}`];
  if (!platformId || !isNonEmptyString(chromeVersion)) return null;
  return (
    'https://storage.googleapis.com/chrome-for-testing-public/' +
    `${chromeVersion.trim()}/${platformId}/chrome-${platformId}.zip`
  );
}

function describeChromeArchiveRequirement({ chromeVersion, platform, arch }) {
  const lines = [
    'screenshots: no archive checksum is recorded for Chrome for Testing ' +
      `${nonEmpty(chromeVersion)} on ${nonEmpty(platform)} ${nonEmpty(arch)}`,
  ];
  const downloadUrl = chromeDownloadUrl(chromeVersion, platform, arch);
  if (downloadUrl) lines.push(`  download the pinned build: ${downloadUrl}`);
  lines.push('  record both values when accepting the change:');
  lines.push(`    ${CHROME_ARCHIVE_REVISION_FLAG}`);
  lines.push(`    ${CHROME_ARCHIVE_SHA256_FLAG}`);
  lines.push(`  find the revision in ${KNOWN_GOOD_VERSIONS_URL}`);
  lines.push('  compute the checksum with: sha256sum <downloaded archive>');
  return lines;
}

/**
 * Resolve the archive metadata for an accept run. The approved pin applies only
 * while the browser build, platform, and architecture are unchanged; a new
 * build must bring its own revision and checksum instead of inheriting stale
 * values. The archive is informational, so this policy never participates in a
 * fingerprint match.
 */
export function resolveChromeArchivePin({
  approved,
  chromeVersion,
  platform,
  arch,
  revision,
  sha256,
} = {}) {
  const hasRevision = isNonEmptyString(revision);
  const hasSha256 = isNonEmptyString(sha256);
  if (hasRevision !== hasSha256) {
    return {
      ok: false,
      lines: [
        'screenshots: --chrome-archive-revision and --chrome-archive-sha256 must be given together',
        ...describeChromeArchiveRequirement({ chromeVersion, platform, arch }),
      ],
    };
  }

  let supplied = null;
  if (hasRevision) {
    try {
      supplied = {
        revision: requireText(revision, '--chrome-archive-revision', CHROME_REVISION_TEXT),
        sha256: requireText(sha256, '--chrome-archive-sha256', CHROME_SHA256_TEXT),
      };
    } catch (error) {
      return {
        ok: false,
        lines: [
          `screenshots: ${error.message}`,
          ...describeChromeArchiveRequirement({ chromeVersion, platform, arch }),
        ],
      };
    }
  }

  if (!chromeDownloadUrl(chromeVersion, platform, arch)) {
    return {
      ok: false,
      lines: [
        'screenshots: no Chrome for Testing archive is known for ' +
          `${nonEmpty(platform)} ${nonEmpty(arch)}`,
        '  fix the platform and architecture pin before accepting the environment.',
      ],
    };
  }

  const approvedArchive = approved?.informational?.chromeArchive ?? null;
  const sameBuild =
    approved !== null &&
    approved !== undefined &&
    approved.chromeVersion === normalizeChromeVersion(chromeVersion) &&
    approved.platform === nonEmpty(platform) &&
    approved.arch === nonEmpty(arch);

  if (sameBuild && !supplied) {
    if (
      isNonEmptyString(approvedArchive?.revision) &&
      isNonEmptyString(approvedArchive?.sha256)
    ) {
      return { ok: true, archive: approvedArchive };
    }
    return {
      ok: false,
      lines: [
        `screenshots: ${CAPTURE_ENVIRONMENT_FILE_LABEL} has no archive checksum for this build`,
        ...describeChromeArchiveRequirement({ chromeVersion, platform, arch }),
      ],
    };
  }

  if (!sameBuild && !supplied) {
    return {
      ok: false,
      lines: [
        `screenshots: Chrome for Testing ${nonEmpty(chromeVersion)} on ` +
          `${nonEmpty(platform)} ${nonEmpty(arch)} is a new pinned build`,
        ...describeChromeArchiveRequirement({ chromeVersion, platform, arch }),
      ],
    };
  }

  if (
    !sameBuild &&
    isNonEmptyString(approvedArchive?.sha256) &&
    supplied.sha256 === approvedArchive.sha256
  ) {
    return {
      ok: false,
      lines: [
        'screenshots: a different Chrome for Testing build cannot reuse the approved archive sha256',
        ...describeChromeArchiveRequirement({ chromeVersion, platform, arch }),
      ],
    };
  }

  return { ok: true, archive: supplied };
}

/**
 * Explain a fingerprint mismatch: every differing field with its expected and
 * actual value, then the pinned build, its archive URL and checksum, the host
 * font packages (normally none), and both deliberate paths (adopt the
 * environment, or verify without writing). The suggested accept command is
 * runnable as printed: a changed build, platform, or architecture also needs
 * the two archive flags.
 */
export function describeEnvironmentMismatches({ approved, mismatches } = {}) {
  const lines = [
    `screenshots: capture environment does not match ${CAPTURE_ENVIRONMENT_FILE_LABEL}`,
  ];
  for (const mismatch of mismatches ?? []) {
    lines.push(`  ${mismatch.field}: expected ${mismatch.expected}, actual ${mismatch.actual}`);
  }
  const buildChanged = (mismatches ?? []).some((mismatch) =>
    BUILD_IDENTITY_FIELDS.has(mismatch?.field),
  );
  lines.push(`  install the pinned browser: ${chromeInstallCommand(approved?.chromeVersion)}`);
  const downloadUrl = chromeDownloadUrl(
    approved?.chromeVersion,
    approved?.platform,
    approved?.arch,
  );
  if (downloadUrl) lines.push(`  pinned download: ${downloadUrl}`);
  const archive = approved?.informational?.chromeArchive;
  if (archive && isNonEmptyString(archive.sha256)) {
    if (isNonEmptyString(archive.revision)) {
      lines.push(`  pinned archive revision: ${archive.revision.trim()}`);
    }
    lines.push(`  pinned archive sha256: ${archive.sha256.trim()}`);
    lines.push(`  install with the recorded archive verified: ${CHROME_VERIFIED_INSTALL_COMMAND}`);
    lines.push(`  re-check the archive on a warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`);
    lines.push('  verify the download: sha256sum <archive>');
  }
  const fontPackages = approved?.informational?.fontPackages ?? [];
  lines.push(
    `  host font packages: ${
      fontPackages.length > 0 ? fontPackages.join(', ') : 'none (all captured glyphs are bundled)'
    }`,
  );
  lines.push('  or point at an existing pinned build: APS_SCREENSHOT_CHROME_PATH=/path/to/chrome');
  lines.push('  nothing was captured or published.');
  lines.push('  to adopt this environment deliberately (recaptures every image and rewrites the record):');
  // A changed build, platform, or architecture replaces the approved archive,
  // so the operator supplies the new values; showing placeholders keeps a
  // copy-paste honest.
  lines.push(`    ${formatAcceptEnvironmentCommand({ archiveFlags: buildChanged })}`);
  return lines;
}

/**
 * Refuse a capture whose platform-font probe failed. A missing font list cannot
 * be checked against the approved record or serialized into a new one, so the
 * decision depends only on the font value and never on whether a record exists
 * or `--accept-environment-change` is set.
 */
export function platformFontRefusal(fonts) {
  if (Array.isArray(fonts) && fonts.length > 0) return { refused: false, lines: [] };
  return {
    refused: true,
    lines: [
      'screenshots: the platform-font probe failed, so this environment cannot be recorded;',
      '  fix the font probe (or install the pinned fonts) and rerun.',
      '  nothing was captured or published.',
    ],
  };
}

/**
 * Format one stable block describing the browser that is about to write the
 * committed images. `platformFonts` is null when the CDP probe failed; it is
 * reported as "unavailable" here, and platformFontRefusal() stops the capture
 * before any shot.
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
  osRelease,
  fontPackages,
} = {}) {
  const flagText = Array.isArray(flags) && flags.length > 0 ? flags.join(' ') : 'none';
  const lines = [
    'screenshots: capture environment',
    `  chrome: ${nonEmpty(chromeVersion)}`,
    `  platform: ${nonEmpty(platform)} ${nonEmpty(arch)}`,
    `  viewport: ${viewportText(viewport)}`,
    `  locale: ${nonEmpty(locale)}, timezone: ${nonEmpty(timezone)}`,
    `  platform fonts: ${platformFontsText(platformFonts)}`,
    `  flags: ${flagText}`,
  ];
  if (isNonEmptyString(osRelease)) lines.push(`  os: ${osRelease.trim()}`);
  const packages = stringList(fontPackages);
  if (packages.length > 0) lines.push(`  font packages: ${packages.join(', ')}`);
  return lines.join('\n');
}
