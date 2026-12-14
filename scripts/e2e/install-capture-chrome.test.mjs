import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadApprovedEnvironment } from './capture-chrome.mjs';
import { CHROME_WARM_CACHE_VERIFY_COMMAND } from './capture-environment.mjs';
import {
  VERIFY_FLAG,
  installCaptureChrome,
  parseInstallChromeArgs,
  resolveCaptureChromeInstallTarget,
  runInstallCaptureChrome,
} from './install-capture-chrome.mjs';

const CACHE_DIR = '/fake/puppeteer-cache';
const ACTUAL_HASH = 'f'.repeat(64);
const SCRIPT = fileURLToPath(new URL('./install-capture-chrome.mjs', import.meta.url));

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
  assert.equal('unpack' in options, false, 'the default install never forces a re-download');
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

test('the CLI accepts only the opt-in verify flag', () => {
  assert.deepEqual(parseInstallChromeArgs([]), { ok: true, verify: false });
  assert.deepEqual(parseInstallChromeArgs([VERIFY_FLAG]), { ok: true, verify: true });

  for (const argv of [
    [VERIFY_FLAG, VERIFY_FLAG],
    ['--bogus'],
    [`${VERIFY_FLAG}=1`],
  ]) {
    const parsed = parseInstallChromeArgs(argv);
    assert.equal(parsed.ok, false, `${argv.join(' ')} must be rejected`);
    assert.equal(parsed.exitCode, 2);
    assert.match(parsed.lines.join('\n'), /usage: node scripts\/e2e\/install-capture-chrome\.mjs/);
  }
});

test('the CLI rejects an unknown flag before it could install anything', () => {
  const spawned = spawnSync(process.execPath, [SCRIPT, '--unknown'], { encoding: 'utf8' });

  assert.equal(spawned.status, 2);
  assert.equal(spawned.stdout, '');
  assert.match(spawned.stderr, /unknown argument "--unknown"/);
  assert.match(spawned.stderr, /usage: node scripts\/e2e\/install-capture-chrome\.mjs/);
});

test('verify downloads into a throwaway cache, re-hashes it, and removes it', async () => {
  const record = approvedRecord();
  const tempDir = '/throwaway/aps-capture-chrome-verify-fixture';
  const archivePath = `${tempDir}/chrome/${record.chromeVersion}-chrome-linux64.zip`;
  const calls = [];
  const removed = [];

  const result = await runInstallCaptureChrome({
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
    verify: true,
    exists: () => {
      throw new Error('verify must not inspect the real cache');
    },
    makeTempDir: async () => tempDir,
    removeDir: async (dir) => {
      removed.push(dir);
    },
    readArchiveHash: async (file) => {
      assert.equal(file, archivePath);
      return record.informational.chromeArchive.sha256.toUpperCase();
    },
    install: async (options) => {
      calls.push(options);
      return archivePath;
    },
  });

  assert.deepEqual(calls, [
    {
      browser: 'chrome',
      buildId: record.chromeVersion,
      platform: 'linux',
      cacheDir: tempDir,
      expectedHash: record.informational.chromeArchive.sha256,
      unpack: false,
    },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verified, true);
  assert.deepEqual(removed, [tempDir]);
  const text = result.lines.join('\n');
  assert.match(text, /verified the recorded Chrome for Testing/);
  assert.match(text, new RegExp(record.informational.chromeArchive.sha256));
  assert.match(text, /throwaway Puppeteer cache/);
});

test('verify fails on a local hash mismatch and still removes the download', async () => {
  const record = approvedRecord();
  const tempDir = '/throwaway/mismatch';
  const removed = [];

  const result = await runInstallCaptureChrome({
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
    verify: true,
    makeTempDir: async () => tempDir,
    removeDir: async (dir) => {
      removed.push(dir);
    },
    readArchiveHash: async () => ACTUAL_HASH,
    install: async () => `${tempDir}/chrome/archive.zip`,
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(removed, [tempDir]);
  const text = result.lines.join('\n');
  assert.match(text, new RegExp(record.informational.chromeArchive.sha256));
  assert.match(text, new RegExp(ACTUAL_HASH));
  assert.match(text, /did not match the recorded sha256/);
  assert.match(text, /was not touched/);
});

test('verify reports the library integrity error with both hashes', async () => {
  const record = approvedRecord();
  const expected = record.informational.chromeArchive.sha256;
  const tempDir = '/throwaway/integrity-error';
  const removed = [];

  const result = await runInstallCaptureChrome({
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
    verify: true,
    makeTempDir: async () => tempDir,
    removeDir: async (dir) => {
      removed.push(dir);
    },
    install: async () => {
      throw new Error(
        'Integrity check failed for downloaded browser archive.\n' +
          '  Expected: ' +
          expected +
          '\n  Actual:   ' +
          ACTUAL_HASH,
      );
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(removed, [tempDir]);
  const text = result.lines.join('\n');
  assert.match(text, new RegExp(expected));
  assert.match(text, new RegExp(ACTUAL_HASH));
  assert.match(text, /Expected:/);
  assert.match(text, /Actual:/);
});

test('verify refuses an archive path outside its throwaway cache', async () => {
  const record = approvedRecord();
  const tempDir = '/throwaway/outside';
  const removed = [];
  let hashed = false;

  const result = await runInstallCaptureChrome({
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
    verify: true,
    makeTempDir: async () => tempDir,
    removeDir: async (dir) => {
      removed.push(dir);
    },
    readArchiveHash: async () => {
      hashed = true;
      return record.informational.chromeArchive.sha256;
    },
    install: async () => `${CACHE_DIR}/chrome/${record.chromeVersion}-chrome-linux64.zip`,
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(hashed, false, 'an outside archive must never be read');
  assert.deepEqual(removed, [tempDir]);
  assert.match(result.lines.join('\n'), /was not downloaded into the throwaway cache/);
});

test('verify succeeds but warns when the throwaway cache cannot be removed', async () => {
  const record = approvedRecord();
  const tempDir = '/throwaway/stuck';

  const result = await runInstallCaptureChrome({
    hostPlatform: record.platform,
    hostArch: record.arch,
    cacheDir: CACHE_DIR,
    verify: true,
    makeTempDir: async () => tempDir,
    removeDir: async () => {
      throw new Error('EBUSY');
    },
    readArchiveHash: async () => record.informational.chromeArchive.sha256,
    install: async () => `${tempDir}/chrome/archive.zip`,
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  const text = result.lines.join('\n');
  assert.match(text, /verified the recorded Chrome for Testing/);
  assert.match(text, /warning: could not remove the throwaway cache/);
  assert.match(text, new RegExp(tempDir));
});

test('verify leaves a real warm cache untouched and deletes the download', async (t) => {
  const record = approvedRecord();
  const warm = mkdtempSync(path.join(os.tmpdir(), 'aps-warm-cache-'));
  t.after(() => rmSync(warm, { recursive: true, force: true }));
  const executable = path.join(
    warm,
    'chrome',
    `linux-${record.chromeVersion}`,
    'chrome-linux64',
    'chrome',
  );
  mkdirSync(path.dirname(executable), { recursive: true });
  writeFileSync(executable, 'warm-browser');
  const before = statSync(executable);

  for (const mode of ['success', 'failure']) {
    let throwaway = null;
    const result = await runInstallCaptureChrome({
      hostPlatform: record.platform,
      hostArch: record.arch,
      cacheDir: warm,
      verify: true,
      install: async (options) => {
        throwaway = options.cacheDir;
        if (mode === 'failure') throw new Error('network down');
        const archivePath = path.join(throwaway, 'chrome', 'archive.zip');
        mkdirSync(path.dirname(archivePath), { recursive: true });
        writeFileSync(archivePath, 'archive-bytes');
        return archivePath;
      },
      readArchiveHash: async () => record.informational.chromeArchive.sha256,
    });

    assert.equal(result.ok, mode === 'success', `${mode} result`);
    assert.notEqual(throwaway, null, `${mode} must create a throwaway cache`);
    assert.equal(existsSync(throwaway), false, `${mode} must remove the throwaway cache`);
    assert.equal(readFileSync(executable, 'utf8'), 'warm-browser');
    const after = statSync(executable);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  }
});
