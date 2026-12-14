import assert from 'node:assert/strict';
import test from 'node:test';
import { loadApprovedEnvironment } from './capture-chrome.mjs';
import { CHROME_WARM_CACHE_VERIFY_COMMAND } from './capture-environment.mjs';
import {
  installCaptureChrome,
  resolveCaptureChromeInstallTarget,
  runInstallCaptureChrome,
} from './install-capture-chrome.mjs';

const CACHE_DIR = '/fake/puppeteer-cache';
const ACTUAL_HASH = 'f'.repeat(64);

function approvedRecord() {
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true, 'the committed capture environment must load');
  return loaded.record;
}

function targetFor(record = approvedRecord()) {
  return resolveCaptureChromeInstallTarget({
    record,
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
  });
}

test('the committed record resolves the pinned build, platform, cache, and hash', () => {
  const record = approvedRecord();
  const target = targetFor(record);

  assert.equal(target.browser, 'chrome');
  assert.equal(target.buildId, record.chromeVersion);
  assert.equal(target.platform, 'linux');
  assert.equal(target.cacheDir, CACHE_DIR);
  assert.equal(target.expectedHash, record.informational.chromeArchive.sha256);
  assert.equal(
    target.executablePath,
    `${CACHE_DIR}/chrome/linux-${record.chromeVersion}/chrome-linux64/chrome`,
  );
  assert.equal(
    target.archivePath,
    `${CACHE_DIR}/chrome/${record.chromeVersion}-chrome-linux64.zip`,
  );
});

test('every recorded platform maps to its @puppeteer/browsers platform id', () => {
  const record = approvedRecord();
  const platforms = [
    ['linux', 'x64', 'linux'],
    ['linux', 'arm64', 'linux_arm'],
    ['darwin', 'x64', 'mac'],
    ['darwin', 'arm64', 'mac_arm'],
    ['win32', 'x64', 'win64'],
  ];

  for (const [platform, arch, expected] of platforms) {
    const target = resolveCaptureChromeInstallTarget({
      record: { ...record, platform, arch },
      hostPlatform: platform,
      hostArch: arch,
      cacheDir: CACHE_DIR,
    });
    assert.equal(target.platform, expected, `${platform} ${arch} must install as ${expected}`);
  }
});

test('an unsupported or foreign platform fails before install', () => {
  const record = approvedRecord();

  assert.throws(
    () =>
      resolveCaptureChromeInstallTarget({
        record: { ...record, platform: 'plan9', arch: 'vax' },
        hostPlatform: 'plan9',
        hostArch: 'vax',
        cacheDir: CACHE_DIR,
      }),
    /no @puppeteer\/browsers platform/,
  );

  assert.throws(
    () =>
      resolveCaptureChromeInstallTarget({
        record,
        hostPlatform: 'darwin',
        hostArch: 'arm64',
        cacheDir: CACHE_DIR,
      }),
    /pins linux x64, but this host is darwin arm64/,
  );
});

test('a fresh install passes the recorded hash to @puppeteer/browsers', async () => {
  const record = approvedRecord();
  const target = targetFor(record);
  const calls = [];

  const result = await installCaptureChrome({
    target,
    exists: () => false,
    install: async (options) => {
      calls.push(options);
      return { executablePath: target.executablePath };
    },
  });

  assert.deepEqual(calls, [
    {
      browser: 'chrome',
      buildId: record.chromeVersion,
      platform: 'linux',
      cacheDir: CACHE_DIR,
      expectedHash: record.informational.chromeArchive.sha256,
    },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.reused, false);
  assert.equal(result.executablePath, target.executablePath);
  const text = result.lines.join('\n');
  assert.match(text, /verified and installed Chrome for Testing/);
  assert.doesNotMatch(text, /re-check the recorded archive on this warm cache/);
});

test('a cached browser is reported as reused, not freshly verified', async () => {
  const target = targetFor();
  let calls = 0;
  let options;

  const result = await installCaptureChrome({
    target,
    exists: (file) => file === target.executablePath,
    install: async (received) => {
      calls += 1;
      options = received;
      return { executablePath: target.executablePath };
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.reused, true);
  assert.equal(options.cacheDir, CACHE_DIR);
  assert.equal('unpack' in options, false);
  const text = result.lines.join('\n');
  assert.match(text, /reused Chrome for Testing/);
  assert.match(text, /was not re-verified/);
  assert.ok(
    result.lines.includes(
      `  re-check the recorded archive on this warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`,
    ),
  );
  assert.doesNotMatch(text, /verified and installed/);
});

test('a checksum mismatch fails loudly and names both hashes without retrying', async () => {
  const record = approvedRecord();
  const target = targetFor(record);
  const expected = record.informational.chromeArchive.sha256;
  let calls = 0;

  const result = await installCaptureChrome({
    target,
    exists: () => false,
    install: async () => {
      calls += 1;
      throw new Error(
        'Integrity check failed for downloaded browser archive.\n' +
          `  URL:      ${target.archivePath}\n` +
          `  Expected: ${expected}\n` +
          `  Actual:   ${ACTUAL_HASH}`,
      );
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  const text = result.lines.join('\n');
  assert.match(text, new RegExp(expected));
  assert.match(text, new RegExp(ACTUAL_HASH));
  assert.match(text, /Expected:/);
  assert.match(text, /Actual:/);
});

test('the CLI runner reads the committed record and uses the same install seam', async () => {
  const record = approvedRecord();
  const calls = [];

  const result = await runInstallCaptureChrome({
    hostPlatform: 'linux',
    hostArch: 'x64',
    cacheDir: CACHE_DIR,
    exists: () => false,
    install: async (options) => {
      calls.push(options);
      return { executablePath: '/fake/cache/chrome-linux64/chrome' };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].buildId, record.chromeVersion);
  assert.equal(calls[0].expectedHash, record.informational.chromeArchive.sha256);
});
