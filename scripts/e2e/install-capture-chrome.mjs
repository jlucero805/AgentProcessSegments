// Install exactly the capture browser committed in
// scripts/e2e/capture-environment.json and verify its recorded archive checksum.
//
// @puppeteer/browsers checks expectedHash while downloading, so the clean-host
// smoke turns the record's SHA-256 into a runtime proof instead of documentation.
// The browser package is imported lazily so the tests need no install, network,
// or real browser. install() returns an existing cache entry before re-reading
// the archive, so a reused browser is reported as such rather than as a fresh
// verification.
import { existsSync } from 'node:fs';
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

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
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

/** Load the committed record, resolve the target, and install it. */
export async function runInstallCaptureChrome({
  file = DEFAULT_ENVIRONMENT_FILE,
  hostPlatform = process.platform,
  hostArch = process.arch,
  cacheDir = defaultCacheDir(),
  install = defaultInstall,
  exists = existsSync,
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
  return installCaptureChrome({ target, install, exists });
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runInstallCaptureChrome();
  const write = result.ok ? console.log : console.error;
  for (const line of result.lines) write(line);
  if (!result.ok) process.exitCode = result.exitCode ?? 1;
}
