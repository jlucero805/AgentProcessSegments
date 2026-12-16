// Pinned capture-browser resolution and record I/O for scripts/screenshots.mjs.
//
// The approved environment record names one exact Chrome for Testing build. This
// module resolves that build from the Puppeteer cache (or an explicit
// APS_SCREENSHOT_CHROME_PATH), reads the small set of host details that are
// recorded for reproduction, and reads/writes the committed JSON (or an
// in-repo file selected by APS_CAPTURE_ENVIRONMENT_FILE for tests). It is the
// only environment module that touches the filesystem or spawns a command, and
// it imports @puppeteer/browsers lazily so its tests never load a browser.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAPTURE_ENVIRONMENT_FILE_LABEL,
  CHROME_VERIFIED_INSTALL_COMMAND,
  CHROME_WARM_CACHE_VERIFY_COMMAND,
  chromeDownloadUrl,
  chromeInstallCommand,
  formatAcceptEnvironmentCommand,
  parseCaptureEnvironmentRecord,
  serializeCaptureEnvironmentRecord,
} from './capture-environment.mjs';

export const DEFAULT_ENVIRONMENT_FILE = fileURLToPath(
  new URL('./capture-environment.json', import.meta.url),
);
export const CHROME_PATH_ENV = 'APS_SCREENSHOT_CHROME_PATH';
export const ENVIRONMENT_FILE_ENV = 'APS_CAPTURE_ENVIRONMENT_FILE';
// Every captured glyph is served by a bundled face now, so the record must not
// claim a host font package. Keep the export so the empty pin is explicit and
// the fixed record schema still has one place to read it from.
export const CAPTURE_FONT_PACKAGES = Object.freeze([]);

const OS_RELEASE_FILE = '/etc/os-release';
const defaultFs = Object.freeze({ writeFileSync, renameSync, rmSync });
const require = createRequire(import.meta.url);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isInsideOrEqual(base, target) {
  const relative = path.relative(base, target);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function findExistingAncestor(target, lstat) {
  let ancestor = target;
  const suffix = [];
  for (;;) {
    try {
      lstat(ancestor);
      return { ancestor, suffix };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

/**
 * Resolve the approved-environment record path for one capture. The default
 * stays the committed record; APS_CAPTURE_ENVIRONMENT_FILE is a narrow test
 * seam that may select another file inside the repository but can never escape
 * it or name a directory. Existing ancestors are canonicalized so a symlink
 * cannot redirect the read/write outside the checkout.
 */
export function resolveApprovedEnvironmentFile({
  root,
  env = process.env,
  lstat = lstatSync,
  realpath = realpathSync,
} = {}) {
  if (typeof root !== 'string' || root === '') {
    throw new TypeError('resolveApprovedEnvironmentFile needs a repository root');
  }
  let canonicalRoot;
  try {
    canonicalRoot = realpath(path.resolve(root));
  } catch (error) {
    throw new Error(`screenshots: cannot resolve repository root ${root}: ${error.message}`, {
      cause: error,
    });
  }
  const configured = env?.[ENVIRONMENT_FILE_ENV];
  if (configured === undefined) {
    return { file: DEFAULT_ENVIRONMENT_FILE, label: CAPTURE_ENVIRONMENT_FILE_LABEL };
  }
  if (!isNonEmptyString(configured)) {
    throw new Error(`screenshots: ${ENVIRONMENT_FILE_ENV} must name a file inside the repository`);
  }
  const raw = configured.trim();
  const resolved = path.resolve(canonicalRoot, raw);
  let found;
  try {
    found = findExistingAncestor(resolved, lstat);
  } catch (error) {
    throw new Error(`screenshots: ${ENVIRONMENT_FILE_ENV} cannot be resolved: ${error.message}`, {
      cause: error,
    });
  }
  let canonicalAncestor;
  try {
    canonicalAncestor = realpath(found.ancestor);
  } catch (error) {
    throw new Error(
      `screenshots: ${ENVIRONMENT_FILE_ENV} cannot be resolved at ${found.ancestor}: ${error.message}`,
      { cause: error },
    );
  }
  const canonical = path.join(canonicalAncestor, ...found.suffix);
  if (!isInsideOrEqual(canonicalRoot, canonical)) {
    throw new Error(`screenshots: ${ENVIRONMENT_FILE_ENV} must stay inside the repository: ${raw}`);
  }
  let stat = null;
  try {
    stat = lstat(canonical);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat?.isDirectory()) {
    throw new Error(
      `screenshots: ${ENVIRONMENT_FILE_ENV} must name a file, not a directory: ${raw}`,
    );
  }
  const relative = path.relative(canonicalRoot, canonical);
  return {
    file: canonical,
    label: relative.split(path.sep).join('/'),
  };
}

export function defaultCacheDir() {
  const configured = process.env.PUPPETEER_CACHE_DIR;
  return isNonEmptyString(configured)
    ? configured.trim()
    : path.join(os.homedir(), '.cache', 'puppeteer');
}

// Fallback for a Puppeteer install that does not expose @puppeteer/browsers at
// the top level: the cache layout has been stable for years, and the resolved
// path is still verified by existsSync and by the browser's own version. The
// directory prefix is @puppeteer/browsers' `${platform}-${buildId}` (linux_arm
// keeps the underscore) and the inner folder is the Chrome for Testing folder
// id (linux-arm64 uses a hyphen).
const CACHE_LAYOUTS = Object.freeze({
  'linux-x64': (version) => `chrome/linux-${version}/chrome-linux64/chrome`,
  'linux-arm64': (version) => `chrome/linux_arm-${version}/chrome-linux-arm64/chrome`,
  'darwin-x64': (version) =>
    `chrome/mac-x64-${version}/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  'darwin-arm64': (version) =>
    `chrome/mac-arm64-${version}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  'win32-x64': (version) => `chrome/win64-${version}/chrome-win64/chrome.exe`,
});

/**
 * Resolve the executable path inside the Puppeteer cache without
 * @puppeteer/browsers. Returns null when the platform has no known layout or
 * the version is blank, so the caller can rethrow the original import error.
 */
export function fallbackExecutablePath({
  cacheDir,
  version,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const layout = CACHE_LAYOUTS[`${platform}-${arch}`];
  if (!layout || !isNonEmptyString(version)) return null;
  return path.join(cacheDir, layout(version.trim()));
}

async function defaultComputeExecutablePath({ version, cacheDir }) {
  try {
    const { computeExecutablePath } = await import('@puppeteer/browsers');
    return computeExecutablePath({ browser: 'chrome', buildId: version, cacheDir });
  } catch (error) {
    const fallback = fallbackExecutablePath({ cacheDir, version });
    if (fallback === null) throw error;
    return fallback;
  }
}

function defaultExec(file, args) {
  return spawnSync(file, args, { encoding: 'utf8' });
}

function defaultPuppeteerVersion() {
  try {
    const version = require('puppeteer/package.json').version;
    return isNonEmptyString(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * Read the committed approved environment. A missing record is a separate
 * reason from an unreadable or invalid one: only the missing case can be
 * bootstrapped by --accept-environment-change.
 */
export function loadApprovedEnvironment({ file = DEFAULT_ENVIRONMENT_FILE, readFile = readFileSync } = {}) {
  let text;
  try {
    text = readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, reason: 'missing', file };
    return { ok: false, reason: 'unreadable', file, error };
  }
  try {
    return { ok: true, record: parseCaptureEnvironmentRecord(text) };
  } catch (error) {
    return { ok: false, reason: 'invalid', file, error };
  }
}

/** Replace the committed record atomically so a crash cannot truncate it. */
export function writeApprovedEnvironment(
  record,
  { file = DEFAULT_ENVIRONMENT_FILE, fs = defaultFs } = {},
) {
  const text = serializeCaptureEnvironmentRecord(record);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, text);
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Leave the original error as the failure the operator sees.
    }
    throw error;
  }
}

/**
 * Explain why the committed record could not be used. A missing record can be
 * bootstrapped, so its hint prints the full accept command with both archive
 * flags; an unreadable or invalid record is always a restore.
 */
export function describeApprovedEnvironmentFailure(
  result,
  { label = CAPTURE_ENVIRONMENT_FILE_LABEL } = {},
) {
  if (result.reason === 'missing') {
    return [
      `screenshots: ${label} is missing`,
      `  restore the committed record: git checkout -- ${label}`,
      '  or bootstrap a new record on this host deliberately (recaptures every image),',
      "  supplying the new browser's archive revision and checksum:",
      `    ${formatAcceptEnvironmentCommand({ archiveFlags: true })}`,
    ];
  }
  if (result.reason === 'invalid') {
    return [
      `screenshots: ${label} is not a usable approved environment`,
      `  ${result.error?.message ?? 'unknown validation error'}`,
      '  restore the committed record; --accept-environment-change will not overwrite it',
    ];
  }
  return [
    `screenshots: could not read ${label}`,
    `  ${result.error?.code ?? 'unknown read error'}`,
    `  restore the committed record: git checkout -- ${label}`,
  ];
}

/**
 * Resolve the exact browser to launch: an explicit path wins, otherwise the
 * pinned build is located in the Puppeteer cache. Nothing is installed here; a
 * miss reports the exact install command instead.
 */
export async function resolveCaptureChrome({
  version,
  explicitPath,
  cacheDir = defaultCacheDir(),
  exists = existsSync,
  computeExecutablePath = defaultComputeExecutablePath,
} = {}) {
  const pinned = isNonEmptyString(version) ? version.trim() : null;
  if (isNonEmptyString(explicitPath)) {
    if (!exists(explicitPath)) {
      return { ok: false, reason: 'explicit-missing', version: pinned, explicitPath };
    }
    return { ok: true, source: 'explicit', version: pinned, executablePath: explicitPath };
  }
  if (pinned === null) return { ok: false, reason: 'no-pinned-version' };

  let executablePath;
  try {
    executablePath = await computeExecutablePath({ version: pinned, cacheDir });
  } catch (error) {
    return { ok: false, reason: 'resolve-failed', version: pinned, error };
  }
  if (!isNonEmptyString(executablePath) || !exists(executablePath)) {
    return { ok: false, reason: 'not-installed', version: pinned, executablePath };
  }
  return { ok: true, source: 'cache', version: pinned, executablePath };
}

/**
 * Explain why the pinned browser could not be resolved, with the exact fix.
 * A record names the approved build and its archive, so the install command,
 * download URL, revision, and checksum come from that record even when this
 * host's platform differs. The host triple is only a bootstrap fallback for a
 * run that has no record yet.
 */
export function describeChromeResolutionFailure(
  result,
  { record = null, hostPlatform = process.platform, hostArch = process.arch } = {},
) {
  const lines = ['screenshots: the pinned capture browser is unavailable'];
  const version = record?.chromeVersion ?? result.version ?? null;
  if (result.reason === 'explicit-missing') {
    lines.push(`  ${CHROME_PATH_ENV} does not exist: ${result.explicitPath}`);
    lines.push('  unset it to use the cached pinned build, or point it at the pinned build');
  } else if (result.reason === 'resolve-failed') {
    lines.push(
      `  could not locate Chrome for Testing ${version}: ${result.error?.message ?? 'unknown error'}`,
    );
    lines.push('  install Puppeteer itself with: npm install --no-save puppeteer');
  } else if (result.reason === 'not-installed') {
    lines.push(`  Chrome for Testing ${version} is not in the Puppeteer cache`);
  }
  lines.push(`  install the pinned browser: ${chromeInstallCommand(version)}`);
  const downloadUrl = chromeDownloadUrl(
    version,
    record?.platform ?? hostPlatform,
    record?.arch ?? hostArch,
  );
  if (downloadUrl) lines.push(`  pinned download: ${downloadUrl}`);
  const archive = record?.informational?.chromeArchive;
  if (isNonEmptyString(archive?.revision) || isNonEmptyString(archive?.sha256)) {
    if (isNonEmptyString(archive.revision)) {
      lines.push(`  pinned archive revision: ${archive.revision.trim()}`);
    }
    if (isNonEmptyString(archive.sha256)) {
      lines.push(`  pinned archive sha256: ${archive.sha256.trim()}`);
      lines.push(`  install with the recorded archive verified: ${CHROME_VERIFIED_INSTALL_COMMAND}`);
      lines.push(`  re-check the archive on a warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`);
    }
    lines.push('  verify the download: sha256sum <archive>');
  }
  lines.push('  or point at an existing pinned build: APS_SCREENSHOT_CHROME_PATH=/path/to/chrome');
  return lines;
}

function readOsRelease({ readFile }) {
  let text;
  try {
    text = readFile(OS_RELEASE_FILE, 'utf8');
  } catch {
    return null;
  }
  const fields = new Map();
  for (const line of String(text).split('\n')) {
    const match = /^(ID|VERSION_ID)=(.*)$/.exec(line.trim());
    if (match) fields.set(match[1], match[2].replace(/^"|"$/g, '').trim());
  }
  const id = fields.get('ID');
  const version = fields.get('VERSION_ID');
  if (!isNonEmptyString(id) || !isNonEmptyString(version)) return null;
  return `${id}-${version}`;
}

function readFontPackages({ exec }) {
  // `dpkg-query -W` with no package names lists every installed package, so a
  // deliberately empty pin must short-circuit instead of querying.
  if (CAPTURE_FONT_PACKAGES.length === 0) return [];
  const format = '${Package} ${Version}\\n';
  let result;
  try {
    result = exec('dpkg-query', ['-W', `-f=${format}`, ...CAPTURE_FONT_PACKAGES]);
  } catch {
    return [];
  }
  if (!result || result.error || result.status !== 0) return [];
  return String(result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Read the host details that are recorded for reproduction but never matched:
 * the distro release, the (empty) host font package list, and the Puppeteer
 * version that resolves the cache layout. Every read degrades to null/[] so a
 * non-Debian host still captures.
 */
export function readHostExtras({
  platform = process.platform,
  readFile = readFileSync,
  exec = defaultExec,
  resolvePuppeteerVersion = defaultPuppeteerVersion,
} = {}) {
  return {
    osRelease: readOsRelease({ readFile }),
    fontPackages: platform === 'linux' ? readFontPackages({ exec }) : [],
    puppeteerVersion: resolvePuppeteerVersion(),
  };
}
