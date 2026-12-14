// Install exactly the capture browser committed in
// scripts/e2e/capture-environment.json and verify its recorded archive checksum.
//
// @puppeteer/browsers checks expectedHash while downloading, so the clean-host
// smoke turns the record's SHA-256 into a runtime proof instead of documentation.
// A warm cache cannot be proven by install() alone, so the opt-in --verify mode
// downloads the archive into a fresh throwaway cache, re-hashes it, and removes
// the download without touching the real cache. The browser package is imported
// lazily so the tests need no install, network, or real browser. install()
// returns an existing cache entry before re-reading the archive, so a reused
// browser is reported as such rather than as a fresh verification.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHROME_WARM_CACHE_VERIFY_COMMAND, chromeDownloadUrl } from './capture-environment.mjs';
import {
  DEFAULT_ENVIRONMENT_FILE,
  defaultCacheDir,
  describeApprovedEnvironmentFailure,
  fallbackExecutablePath,
  loadApprovedEnvironment,
} from './capture-chrome.mjs';

// @puppeteer/browsers platform ids. These are not the Chrome for Testing
// download-folder ids in CHROME_PLATFORMS (linux64, linux-arm64, ...).
const INSTALL_PLATFORMS = Object.freeze({
  'linux-x64': 'linux',
  'linux-arm64': 'linux_arm',
  'darwin-x64': 'mac',
  'darwin-arm64': 'mac_arm',
  'win32-x64': 'win64',
});

export const VERIFY_FLAG = '--verify';
const USAGE = `usage: node scripts/e2e/install-capture-chrome.mjs [${VERIFY_FLAG}]`;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function usageError(line) {
  return { ok: false, exitCode: 2, lines: [`screenshots: ${line}; ${USAGE}`] };
}

/**
 * Parse the helper's CLI arguments. Only the opt-in verification mode exists;
 * a typo must fail loudly instead of silently falling back to the default
 * install, which cannot prove the archive on a warm cache.
 */
export function parseInstallChromeArgs(argv = []) {
  let verify = false;
  for (const arg of argv) {
    if (arg === VERIFY_FLAG) {
      if (verify) return usageError(`${VERIFY_FLAG} given more than once`);
      verify = true;
      continue;
    }
    return usageError(`unknown argument "${arg}"`);
  }
  return { ok: true, verify };
}

function isMissingBrowsersPackage(error) {
  return (
    error?.code === 'ERR_MODULE_NOT_FOUND' &&
    /Cannot find (package|module) '@puppeteer\/browsers'/.test(error?.message ?? '')
  );
}

async function defaultInstall(options) {
  let browsers;
  try {
    browsers = await import('@puppeteer/browsers');
  } catch (error) {
    if (isMissingBrowsersPackage(error)) {
      throw new Error(
        '@puppeteer/browsers is not installed; run: npm install --no-save puppeteer',
        { cause: error },
      );
    }
    throw error;
  }
  return browsers.install(options);
}

function defaultMakeTempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'aps-capture-chrome-verify-'));
}

async function defaultReadArchiveHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function defaultRemoveDir(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** True when child resolves strictly inside parent, with no traversal escape. */
function isInsideDir(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolve the exact install call for one approved record. The record's platform
 * and architecture must match this host: the capture resolves the browser from
 * the host's cache layout, so installing a foreign build would only create an
 * entry the capture can never launch.
 */
export function resolveCaptureChromeInstallTarget({
  record,
  hostPlatform = process.platform,
  hostArch = process.arch,
  cacheDir = defaultCacheDir(),
} = {}) {
  if (!record || typeof record !== 'object') {
    throw new Error('screenshots: the approved environment record is missing');
  }
  const recordPlatform = isNonEmptyString(record.platform) ? record.platform.trim() : '';
  const recordArch = isNonEmptyString(record.arch) ? record.arch.trim() : '';
  const recordTriple = `${recordPlatform}-${recordArch}`;
  const platform = INSTALL_PLATFORMS[recordTriple];
  if (!platform) {
    throw new Error(
      `screenshots: the approved environment pins ${recordPlatform} ${recordArch}, ` +
        'which has no @puppeteer/browsers platform',
    );
  }
  if (recordTriple !== `${hostPlatform}-${hostArch}`) {
    throw new Error(
      `screenshots: the approved environment pins ${recordPlatform} ${recordArch}, ` +
        `but this host is ${hostPlatform} ${hostArch}; ` +
        'run the verified install on the recorded platform',
    );
  }
  const expectedHash = record?.informational?.chromeArchive?.sha256;
  if (!isNonEmptyString(expectedHash)) {
    throw new Error('screenshots: the approved environment record has no Chrome archive sha256');
  }
  const downloadUrl = chromeDownloadUrl(record.chromeVersion, recordPlatform, recordArch);
  if (downloadUrl === null) {
    throw new Error(
      `screenshots: no Chrome for Testing archive is known for ${recordPlatform} ${recordArch}`,
    );
  }
  const archiveName = `${record.chromeVersion.trim()}-${path.basename(new URL(downloadUrl).pathname)}`;
  return {
    browser: 'chrome',
    buildId: record.chromeVersion.trim(),
    platform,
    cacheDir,
    expectedHash: expectedHash.trim(),
    executablePath: fallbackExecutablePath({
      cacheDir,
      version: record.chromeVersion,
      platform: recordPlatform,
      arch: recordArch,
    }),
    archivePath: path.join(cacheDir, 'chrome', archiveName),
  };
}

function describeInstallFailure(target, error) {
  const detail = String(error?.message ?? error ?? 'unknown error').trim();
  return [
    `screenshots: could not install Chrome for Testing ${target.buildId} with the recorded archive`,
    `  expected sha256: ${target.expectedHash}`,
    ...(detail === '' ? [] : detail.split('\n').map((line) => `  ${line}`)),
  ];
}

/**
 * Install one resolved target. Returns { ok, lines } so the CLI and tests share
 * the exact output; a rejected install is never retried without expectedHash.
 */
export async function installCaptureChrome({
  target,
  install = defaultInstall,
  exists = existsSync,
} = {}) {
  const reused = [target?.executablePath, target?.archivePath].some(
    (file) => isNonEmptyString(file) && exists(file),
  );

  let installed;
  try {
    installed = await install({
      browser: target.browser,
      buildId: target.buildId,
      platform: target.platform,
      cacheDir: target.cacheDir,
      expectedHash: target.expectedHash,
    });
  } catch (error) {
    return { ok: false, exitCode: 1, reused, lines: describeInstallFailure(target, error) };
  }

  const executablePath = installed?.executablePath;
  if (!isNonEmptyString(executablePath)) {
    return {
      ok: false,
      exitCode: 1,
      reused,
      lines: [
        `screenshots: installing Chrome for Testing ${target.buildId} returned no executable path`,
      ],
    };
  }

  const lines = reused
    ? [
        `screenshots: reused Chrome for Testing ${target.buildId} from the Puppeteer cache at ${executablePath}`,
        '  the recorded archive sha256 was not re-verified on this run; ' +
          'the clean-host smoke proves the fresh download.',
        `  re-check the recorded archive on this warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`,
      ]
    : [
        `screenshots: verified and installed Chrome for Testing ${target.buildId} at ${executablePath}`,
        `  archive sha256: ${target.expectedHash}`,
      ];
  return { ok: true, exitCode: 0, executablePath, reused, lines };
}

function describeVerifyFailure(target, error) {
  const detail = String(error?.message ?? error ?? 'unknown error').trim();
  return [
    `screenshots: could not verify the recorded Chrome for Testing ${target.buildId} archive`,
    `  expected sha256: ${target.expectedHash}`,
    ...(detail === '' ? [] : detail.split('\n').map((line) => `  ${line}`)),
    `  the Puppeteer cache at ${target.cacheDir} was not touched`,
  ];
}

/**
 * Prove the recorded archive on a warm cache without touching it. A fresh
 * throwaway cache is required because `install({ unpack: false })` returns an
 * existing archive path before hashing; reusing any path would prove nothing.
 */
export async function verifyCaptureChromeArchive({
  target,
  install = defaultInstall,
  makeTempDir = defaultMakeTempDir,
  readArchiveHash = defaultReadArchiveHash,
  removeDir = defaultRemoveDir,
} = {}) {
  let tempDir;
  let result;
  try {
    tempDir = await makeTempDir();
    const archivePath = await install({
      browser: target.browser,
      buildId: target.buildId,
      platform: target.platform,
      cacheDir: tempDir,
      expectedHash: target.expectedHash,
      unpack: false,
    });
    if (!isNonEmptyString(archivePath) || !isInsideDir(tempDir, archivePath)) {
      const returned = isNonEmptyString(archivePath) ? archivePath : '(no archive path returned)';
      result = {
        ok: false,
        exitCode: 1,
        verified: false,
        lines: [
          `screenshots: the Chrome for Testing ${target.buildId} archive was not downloaded into the throwaway cache`,
          `  returned archive: ${returned}`,
          `  throwaway cache: ${tempDir}`,
          `  the Puppeteer cache at ${target.cacheDir} was not touched`,
        ],
      };
      return result;
    }

    const actualHash = String(await readArchiveHash(archivePath)).trim().toLowerCase();
    if (actualHash !== target.expectedHash.trim().toLowerCase()) {
      result = {
        ok: false,
        exitCode: 1,
        verified: false,
        lines: [
          `screenshots: the verified archive for Chrome for Testing ${target.buildId} did not match the recorded sha256`,
          `  expected sha256: ${target.expectedHash}`,
          `  actual sha256: ${actualHash === '' ? '(none)' : actualHash}`,
          `  the Puppeteer cache at ${target.cacheDir} was not touched`,
        ],
      };
      return result;
    }

    result = {
      ok: true,
      exitCode: 0,
      verified: true,
      lines: [
        `screenshots: verified the recorded Chrome for Testing ${target.buildId} archive`,
        `  archive sha256: ${target.expectedHash}`,
        `  downloaded to a throwaway Puppeteer cache at ${tempDir}`,
      ],
    };
    return result;
  } catch (error) {
    result = { ok: false, exitCode: 1, verified: false, lines: describeVerifyFailure(target, error) };
    return result;
  } finally {
    if (isNonEmptyString(tempDir)) {
      try {
        await removeDir(tempDir);
      } catch (error) {
        const detail = String(error?.message ?? error ?? 'unknown error').trim();
        const warning = `screenshots: warning: could not remove the throwaway cache at ${tempDir}: ${detail}`;
        if (result) result.lines.push(warning);
      }
    }
  }
}

/** Load the committed record, resolve the target, and install or verify it. */
export async function runInstallCaptureChrome({
  file = DEFAULT_ENVIRONMENT_FILE,
  hostPlatform = process.platform,
  hostArch = process.arch,
  cacheDir = defaultCacheDir(),
  install = defaultInstall,
  exists = existsSync,
  verify = false,
  makeTempDir = defaultMakeTempDir,
  readArchiveHash = defaultReadArchiveHash,
  removeDir = defaultRemoveDir,
} = {}) {
  const loaded = loadApprovedEnvironment({ file });
  if (!loaded.ok) {
    return { ok: false, exitCode: 1, lines: describeApprovedEnvironmentFailure(loaded) };
  }

  let target;
  try {
    target = resolveCaptureChromeInstallTarget({
      record: loaded.record,
      hostPlatform,
      hostArch,
      cacheDir,
    });
  } catch (error) {
    return { ok: false, exitCode: 1, lines: [String(error?.message ?? error)] };
  }
  if (verify) {
    return verifyCaptureChromeArchive({ target, install, makeTempDir, readArchiveHash, removeDir });
  }
  return installCaptureChrome({ target, install, exists });
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const parsed = parseInstallChromeArgs(process.argv.slice(2));
  if (!parsed.ok) {
    for (const line of parsed.lines) console.error(line);
    process.exitCode = parsed.exitCode ?? 2;
  } else {
    const result = await runInstallCaptureChrome({ verify: parsed.verify });
    const write = result.ok ? console.log : console.error;
    for (const line of result.lines) write(line);
    if (!result.ok) process.exitCode = result.exitCode ?? 1;
  }
}
