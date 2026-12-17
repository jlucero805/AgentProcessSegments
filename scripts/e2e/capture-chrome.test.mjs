import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CHROME_WARM_CACHE_VERIFY_COMMAND,
  formatAcceptEnvironmentCommand,
} from './capture-environment.mjs';
import {
  CHROME_PATH_ENV,
  DEFAULT_ENVIRONMENT_FILE,
  describeApprovedEnvironmentFailure,
  describeChromeResolutionFailure,
  fallbackExecutablePath,
  loadApprovedEnvironment,
  publishStagedEnvironment,
  readHostExtras,
  resolveCaptureChrome,
  stageApprovedEnvironment,
  writeApprovedEnvironment,
} from './capture-chrome.mjs';
import { testTmpDir } from '../test-tmp.mjs';

const PINNED = '159.0.8154.59';
const OS_RELEASE = [
  'PRETTY_NAME="Ubuntu 26.04.1 LTS"',
  'NAME="Ubuntu"',
  'VERSION_ID="26.04"',
  'ID=ubuntu',
].join('\n');

function tempDir(t) {
  const dir = testTmpDir('aps-capture-chrome-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the committed record loads through the default path-less reader', () => {
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.record.chromeVersion, PINNED);
  assert.equal(DEFAULT_ENVIRONMENT_FILE.endsWith('scripts/e2e/capture-environment.json'), true);
});

test('a missing, unreadable, or invalid record reports its own reason', () => {
  const missing = loadApprovedEnvironment({
    readFile: () => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing');

  const unreadable = loadApprovedEnvironment({
    readFile: () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  });
  assert.equal(unreadable.reason, 'unreadable');

  const invalid = loadApprovedEnvironment({ readFile: () => '{"schemaVersion": 99}' });
  assert.equal(invalid.reason, 'invalid');
  assert.match(invalid.error.message, /schemaVersion/);
});

test('the record failure descriptions name the restore and the full bootstrap command', () => {
  const missingLines = describeApprovedEnvironmentFailure({ reason: 'missing' });
  const missing = missingLines.join('\n');
  assert.match(missing, /scripts\/e2e\/capture-environment\.json is missing/);
  assert.match(missing, /git checkout -- scripts\/e2e\/capture-environment\.json/);
  assert.match(
    missing,
    /^ {4}node scripts\/screenshots\.mjs --accept-environment-change --chrome-archive-revision=<digits> --chrome-archive-sha256=<64 lowercase hex>$/m,
  );
  assert.match(missing, /recaptures every image/);
  assert.match(missing, /archive revision and checksum/);
  const hint = missingLines.find((line) => line.includes('--accept-environment-change'));
  assert.equal(hint, `    ${formatAcceptEnvironmentCommand({ archiveFlags: true })}`);

  const invalid = describeApprovedEnvironmentFailure({
    reason: 'invalid',
    error: new Error('chromeVersion must match'),
  }).join('\n');
  assert.match(invalid, /is not a usable approved environment/);
  assert.match(invalid, /chromeVersion must match/);
  assert.match(invalid, /will not overwrite it/);
  assert.doesNotMatch(invalid, /--chrome-archive-revision/);
  assert.doesNotMatch(invalid, /--chrome-archive-sha256/);
  assert.doesNotMatch(invalid, /node scripts\/screenshots\.mjs --accept-environment-change/);

  const unreadable = describeApprovedEnvironmentFailure({
    reason: 'unreadable',
    error: Object.assign(new Error('denied'), { code: 'EACCES' }),
  }).join('\n');
  assert.match(unreadable, /EACCES/);
  assert.doesNotMatch(unreadable, /denied/);
  assert.doesNotMatch(unreadable, /--chrome-archive-revision/);
  assert.doesNotMatch(unreadable, /--chrome-archive-sha256/);
  assert.doesNotMatch(unreadable, /node scripts\/screenshots\.mjs --accept-environment-change/);
});

test('an explicit APS_SCREENSHOT_CHROME_PATH wins over the cache', async () => {
  const explicitPath = path.join('/fake/cache', 'chrome-linux64', 'chrome');
  const resolved = await resolveCaptureChrome({
    version: PINNED,
    explicitPath,
    exists: () => true,
    computeExecutablePath: () => {
      throw new Error('must not resolve the cache when a path is set');
    },
  });

  assert.deepEqual(resolved, {
    ok: true,
    source: 'explicit',
    version: PINNED,
    executablePath: explicitPath,
  });
});

test('a missing explicit path fails with the pointing override named', async () => {
  const resolved = await resolveCaptureChrome({
    version: PINNED,
    explicitPath: '/missing/chrome',
    exists: () => false,
  });

  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'explicit-missing');
  const text = describeChromeResolutionFailure(resolved).join('\n');
  assert.match(text, new RegExp(CHROME_PATH_ENV));
  assert.match(text, /\/missing\/chrome/);
});

test('the pinned build resolves from the Puppeteer cache', async () => {
  const calls = [];
  const resolved = await resolveCaptureChrome({
    version: PINNED,
    cacheDir: '/fake/cache',
    exists: (file) => file === `/fake/cache/chrome/linux-${PINNED}/chrome-linux64/chrome`,
    computeExecutablePath: async ({ version, cacheDir }) => {
      calls.push({ version, cacheDir });
      return `/fake/cache/chrome/linux-${version}/chrome-linux64/chrome`;
    },
  });

  assert.deepEqual(calls, [{ version: PINNED, cacheDir: '/fake/cache' }]);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, 'cache');
  assert.equal(
    resolved.executablePath,
    `/fake/cache/chrome/linux-${PINNED}/chrome-linux64/chrome`,
  );
});

test('a pinned build that is not installed names the exact install command', async () => {
  const resolved = await resolveCaptureChrome({
    version: PINNED,
    cacheDir: '/fake/cache',
    exists: () => false,
    computeExecutablePath: async ({ version }) =>
      `/fake/cache/chrome/linux-${version}/chrome-linux64/chrome`,
  });

  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'not-installed');
  const text = describeChromeResolutionFailure(resolved, {
    hostPlatform: 'darwin',
    hostArch: 'arm64',
  }).join('\n');
  assert.match(text, new RegExp(`npx puppeteer browsers install chrome@${PINNED.replace(/\./g, '\\.')}`));
  assert.match(
    text,
    new RegExp(
      `pinned download: https://storage\\.googleapis\\.com/chrome-for-testing-public/` +
        `${PINNED.replace(/\./g, '\\.')}/mac-arm64/chrome-mac-arm64\\.zip`,
    ),
  );
  assert.doesNotMatch(text, /pinned archive revision|pinned archive sha256/);
  assert.doesNotMatch(text, /install-capture-chrome/);
  assert.match(text, new RegExp(CHROME_PATH_ENV));
});

test('a record archive wins over a non-linux host', () => {
  const record = {
    chromeVersion: PINNED,
    platform: 'linux',
    arch: 'x64',
    informational: {
      chromeArchive: {
        revision: '1739869',
        sha256: '90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423',
      },
    },
  };

  const text = describeChromeResolutionFailure(
    { ok: false, reason: 'not-installed', version: PINNED },
    { record, hostPlatform: 'darwin', hostArch: 'arm64' },
  ).join('\n');

  assert.match(text, /pinned download: https:\/\/storage\.googleapis\.com\/chrome-for-testing-public\//);
  assert.match(text, /\/linux64\/chrome-linux64\.zip/);
  assert.match(text, /pinned archive revision: 1739869/);
  assert.match(
    text,
    /pinned archive sha256: 90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423/,
  );
  assert.match(
    text,
    /install with the recorded archive verified: node scripts\/e2e\/install-capture-chrome\.mjs/,
  );
  assert.ok(
    text
      .split('\n')
      .includes(`  re-check the archive on a warm cache: ${CHROME_WARM_CACHE_VERIFY_COMMAND}`),
  );
  assert.match(text, /verify the download: sha256sum <archive>/);
  assert.doesNotMatch(text, /mac-arm64/);
});

test('a record without an archive hash omits the warm-cache hint', () => {
  const record = {
    chromeVersion: PINNED,
    platform: 'linux',
    arch: 'x64',
    informational: {},
  };

  const text = describeChromeResolutionFailure(
    { ok: false, reason: 'not-installed', version: PINNED },
    { record, hostPlatform: 'linux', hostArch: 'x64' },
  ).join('\n');

  assert.doesNotMatch(text, /re-check the archive on a warm cache/);
  assert.doesNotMatch(text, /install-capture-chrome\.mjs/);
});

test('an unresolvable cache and a versionless request stay distinct', async () => {
  const failed = await resolveCaptureChrome({
    version: PINNED,
    computeExecutablePath: async () => {
      throw new Error('Cannot find package @puppeteer/browsers');
    },
  });
  assert.equal(failed.reason, 'resolve-failed');
  assert.match(describeChromeResolutionFailure(failed).join('\n'), /npm install --no-save puppeteer/);

  const bootstrap = await resolveCaptureChrome({});
  assert.deepEqual(bootstrap, { ok: false, reason: 'no-pinned-version' });
});

test('the record is written atomically and round-trips through the loader', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);

  writeApprovedEnvironment(loaded.record, { file });
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
  const reread = loadApprovedEnvironment({ file });
  assert.equal(reread.ok, true);
  assert.deepEqual(reread.record, loaded.record);
});

test('a record stages beside the final file and replaces it only on publish', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);
  writeFileSync(file, 'previous record\n');

  const staged = stageApprovedEnvironment(loaded.record, { file });
  assert.equal(staged.file, file);
  assert.equal(staged.hadPrevious, true);
  assert.deepEqual(readdirSync(dir).sort(), [
    'capture-environment.json',
    'capture-environment.json.previous',
    'capture-environment.json.tmp',
  ]);
  assert.equal(readFileSync(file, 'utf8'), 'previous record\n');
  assert.equal(loadApprovedEnvironment({ file: staged.staged }).ok, true);

  publishStagedEnvironment(staged);
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
  assert.deepEqual(loadApprovedEnvironment({ file }).record, loaded.record);
});

test('a missing record stages without a backup and publishes on demand', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);

  const staged = stageApprovedEnvironment(loaded.record, { file });
  assert.equal(staged.hadPrevious, false);
  assert.deepEqual(readdirSync(dir), ['capture-environment.json.tmp']);

  publishStagedEnvironment(staged);
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
  assert.equal(loadApprovedEnvironment({ file }).ok, true);
});

test('a record temp-write failure cleans its temp and keeps the previous record', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);
  writeFileSync(file, 'previous record\n');
  const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const fs = {
    copyFileSync,
    renameSync,
    rmSync,
    writeFileSync(target, ...args) {
      if (target.endsWith('.tmp')) throw failure;
      return writeFileSync(target, ...args);
    },
  };

  assert.throws(
    () => stageApprovedEnvironment(loaded.record, { file, fs }),
    (error) => error === failure,
  );
  assert.equal(readFileSync(file, 'utf8'), 'previous record\n');
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
});

test('a record backup-copy failure cleans its temp and keeps the previous record', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);
  writeFileSync(file, 'previous record\n');
  const failure = Object.assign(new Error('disk full copying backup'), { code: 'ENOSPC' });
  const fs = {
    copyFileSync() {
      throw failure;
    },
    renameSync,
    rmSync,
    writeFileSync,
  };

  assert.throws(
    () => stageApprovedEnvironment(loaded.record, { file, fs }),
    (error) => error === failure,
  );
  assert.equal(readFileSync(file, 'utf8'), 'previous record\n');
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
});

test('a record rename failure cleans its temp and backup and keeps the previous record', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const loaded = loadApprovedEnvironment();
  assert.equal(loaded.ok, true);
  writeFileSync(file, 'previous record\n');
  const failure = new Error('simulated record rename failure');
  const fs = {
    copyFileSync,
    writeFileSync,
    rmSync,
    renameSync(from, to) {
      if (to === file) throw failure;
      return renameSync(from, to);
    },
  };

  assert.throws(
    () => writeApprovedEnvironment(loaded.record, { file, fs }),
    (error) => error === failure,
  );
  assert.equal(readFileSync(file, 'utf8'), 'previous record\n');
  assert.deepEqual(readdirSync(dir), ['capture-environment.json']);
});

test('an invalid record fails before any file is written', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'capture-environment.json');
  const before = readdirSync(dir);

  assert.throws(() => writeApprovedEnvironment({ schemaVersion: 99 }, { file }), /schemaVersion/);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(existsSync(file), false);
});

test('host extras record the distro, no font packages, and the Puppeteer version', () => {
  const extras = readHostExtras({
    platform: 'linux',
    readFile: (file) => {
      assert.equal(file, '/etc/os-release');
      return OS_RELEASE;
    },
    exec: () => {
      throw new Error('dpkg-query must not run with an empty font package pin');
    },
    resolvePuppeteerVersion: () => '26.0.0',
  });

  assert.deepEqual(extras, {
    osRelease: 'ubuntu-26.04',
    fontPackages: [],
    puppeteerVersion: '26.0.0',
  });
  assert.equal(JSON.stringify(extras).includes(os.homedir()), false);
});

test('host extras degrade instead of failing the capture', () => {
  const extras = readHostExtras({
    platform: 'linux',
    readFile: () => {
      throw Object.assign(new Error('no os-release'), { code: 'ENOENT' });
    },
    exec: () => ({ status: 1, stdout: '', stderr: 'no dpkg' }),
    resolvePuppeteerVersion: () => null,
  });
  assert.deepEqual(extras, { osRelease: null, fontPackages: [], puppeteerVersion: null });

  const mac = readHostExtras({
    platform: 'darwin',
    readFile: () => {
      throw new Error('not linux');
    },
    exec: () => {
      throw new Error('dpkg-query must not run on darwin');
    },
    resolvePuppeteerVersion: () => null,
  });
  assert.deepEqual(mac, { osRelease: null, fontPackages: [], puppeteerVersion: null });
});

test('the record includes no host font package', () => {
  const file = readFileSync(DEFAULT_ENVIRONMENT_FILE, 'utf8');
  const record = JSON.parse(file);
  assert.deepEqual(record.informational.fontPackages, []);
  assert.doesNotMatch(file, /fonts-dejavu/);
  assert.doesNotMatch(file, /\/root|\/Users|@/);
});

test('the cache fallback mirrors the Puppeteer layout for each platform', () => {
  const cacheDir = path.join('/tmp', 'puppeteer-cache');

  assert.equal(
    fallbackExecutablePath({ cacheDir, version: PINNED, platform: 'linux', arch: 'arm64' }),
    path.join(cacheDir, `chrome/linux_arm-${PINNED}/chrome-linux-arm64/chrome`),
  );
  assert.equal(
    fallbackExecutablePath({ cacheDir, version: PINNED, platform: 'linux', arch: 'x64' }),
    path.join(cacheDir, `chrome/linux-${PINNED}/chrome-linux64/chrome`),
  );
  assert.equal(
    fallbackExecutablePath({ cacheDir, version: PINNED, platform: 'darwin', arch: 'arm64' }),
    path.join(
      cacheDir,
      `chrome/mac-arm64-${PINNED}/chrome-mac-arm64/` +
        'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    ),
  );
  assert.equal(
    fallbackExecutablePath({ cacheDir, version: PINNED, platform: 'win32', arch: 'x64' }),
    path.join(cacheDir, `chrome/win64-${PINNED}/chrome-win64/chrome.exe`),
  );
  assert.equal(
    fallbackExecutablePath({ cacheDir, version: PINNED, platform: 'plan9', arch: 'vax' }),
    null,
  );
  assert.equal(
    fallbackExecutablePath({ cacheDir, version: '', platform: 'linux', arch: 'arm64' }),
    null,
  );
});
