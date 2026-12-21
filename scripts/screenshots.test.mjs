// End-to-end guard for scripts/screenshots.mjs: a skipped capture must never
// look like a refresh of the committed images. The policy itself is unit-tested
// in scripts/e2e/puppeteer.test.mjs; this file spawns the real script with a
// module-resolution hook, so the top-level wiring, exit code, output stream, and
// untouched PNGs are proven without Puppeteer, Chrome, or a built app. Source
// checks also prove every data-testid hook and Help slug the capture uses exists
// in production code, that every matcher stays exact and single-owner
// (scripts/e2e/screenshot-contract.mjs), and that it never clicks or scans
// visible body copy. The expected images come from the capture script itself,
// and the README paragraph that documents it must name every one, so a new
// capture cannot leave the docs stale.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOARD_COLUMN_LANES, BOARD_COLUMN_SELECTOR } from './e2e/board-columns.mjs';
import { CHROME_PATH_ENV, ENVIRONMENT_FILE_ENV } from './e2e/capture-chrome.mjs';
import {
  chromeDownloadUrl,
  parseCaptureEnvironmentRecord,
} from './e2e/capture-environment.mjs';
import {
  boardColumnProblems,
  collectScreenshotContractProblems,
} from './e2e/screenshot-contract.mjs';
import { SCREENSHOT_STAGE_PREFIX } from './e2e/screenshot-output.mjs';
import { testTmpDir } from './test-tmp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repoRoot, 'scripts', 'screenshots.mjs');
const committedRecordFile = path.join(repoRoot, 'scripts', 'e2e', 'capture-environment.json');

function captureLabelsFromScript() {
  const source = readFileSync(script, 'utf8');
  const block = source.match(/const shots = Object\.freeze\(\{([\s\S]*?)\n\}\);/);
  assert.ok(block, 'scripts/screenshots.mjs must define the shots object');
  const labels = [...block[1].matchAll(/path\.join\(shotsDir,\s*'([^']+\.png)'\)/g)].map(
    (match) => `docs/screenshots/${match[1]}`,
  );
  assert.ok(labels.length > 0, 'scripts/screenshots.mjs must define at least one capture');
  return labels;
}

const captureLabels = captureLabelsFromScript();
const images = captureLabels.map((label) => ({ label, file: path.join(repoRoot, label) }));

function snapshotImages() {
  return images.map(({ file }) => {
    const { mtimeMs, size } = statSync(file);
    return { mtimeMs, size };
  });
}

const MISSING_MODULE_HOOK = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'puppeteer') {
    const error = new Error(
      "Cannot find package 'puppeteer' imported from /repo/scripts/screenshots.mjs",
    );
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  }
  return nextResolve(specifier, context);
}
`;

const BROKEN_INSTALL_HOOK = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'puppeteer') throw new Error('simulated broken puppeteer install');
  return nextResolve(specifier, context);
}
`;

const FAKE_PUPPETEER_HOOK = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'puppeteer') {
    const source = 'export default { executablePath() {' +
      ' throw new Error("simulated bootstrap browser failure"); } };';
    return {
      url: 'data:text/javascript,' + encodeURIComponent(source),
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
`;

const UNREADABLE_RECORD_PRELOAD = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const target = path.resolve(process.env[${JSON.stringify(ENVIRONMENT_FILE_ENV)}] ?? '');
const readFileSync = fs.readFileSync;
fs.readFileSync = function patchedReadFileSync(file, ...args) {
  if (target !== '' && path.resolve(String(file)) === target) {
    throw Object.assign(new Error('simulated unreadable approved environment record'), {
      code: 'EACCES',
    });
  }
  return readFileSync.call(this, file, ...args);
};
syncBuiltinESMExports();
`;

let recordFixtureSerial = 0;
function recordFixtureFile(kind, extension) {
  recordFixtureSerial += 1;
  return path.join(
    repoRoot,
    'scripts',
    'e2e',
    `.${kind}-capture-environment-${process.pid}-${Date.now()}-${recordFixtureSerial}.${extension}`,
  );
}

function recordLabel(file) {
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

function missingEnvironmentFile(t) {
  const file = recordFixtureFile('missing', 'json');
  rmSync(file, { force: true });
  t.after(() => rmSync(file, { force: true }));
  return file;
}

function invalidEnvironmentFile(t) {
  const file = recordFixtureFile('invalid', 'json');
  writeFileSync(file, '{"schemaVersion": 99}');
  t.after(() => rmSync(file, { force: true }));
  return file;
}

function unreadableEnvironmentFile(t) {
  const file = recordFixtureFile('unreadable', 'json');
  writeFileSync(file, '{"schemaVersion": 2}\n');
  t.after(() => rmSync(file, { force: true }));
  return file;
}

function environmentFileLink(t, kind, target) {
  const link = recordFixtureFile(kind, 'link');
  rmSync(link, { force: true });
  t.after(() => rmSync(link, { force: true }));
  symlinkSync(target, link);
  return link;
}

function outsideTempDir(t) {
  const dir = testTmpDir('aps-screenshots-outside-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertNoResolverFallback(result) {
  for (const needle of [
    'is missing',
    'node scripts/screenshots.mjs --accept-environment-change',
    '--chrome-archive-revision',
    '--chrome-archive-sha256',
    'cannot bootstrap the environment record without a browser',
    'puppeteer is not installed',
    'the pinned capture browser is unavailable',
  ]) {
    assert.equal(
      result.stderr.includes(needle),
      false,
      `resolver refusal must not print ${JSON.stringify(needle)}:\n${result.stderr}`,
    );
  }
}

function singleRefusalLine(result) {
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.equal(lines.length, 2, `stderr must be exactly one line:\n${result.stderr}`);
  assert.equal(lines[1], '');
  assertNoResolverFallback(result);
  return lines[0];
}

function runRefusalPair(t, value) {
  const beforeImages = snapshotImages();
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const runs = [];
  for (const args of [[], ['--accept-environment-change']]) {
    const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, args, {
      env: { [ENVIRONMENT_FILE_ENV]: value },
    });
    const line = singleRefusalLine(result);
    assert.equal(
      readFileSync(committedRecordFile, 'utf8'),
      beforeRecord,
      'a resolver refusal must leave the committed record unchanged',
    );
    assert.deepEqual(
      snapshotImages(),
      beforeImages,
      'a resolver refusal must leave every committed image untouched',
    );
    assert.equal(existsSync(`${committedRecordFile}.tmp`), false);
    runs.push({ args, line, result });
  }
  assert.equal(
    runs[1].line,
    runs[0].line,
    '--accept-environment-change must not change a resolver refusal',
  );
  return runs;
}

function assertFixedResolverRefusal(t, value, expectedLine) {
  const runs = runRefusalPair(t, value);
  for (const { result } of runs) {
    assert.equal(result.stderr, `${expectedLine}\n`);
  }
  return runs;
}

function assertDynamicResolverRefusal(t, value, expectedPrefix, fragments) {
  const runs = runRefusalPair(t, value);
  for (const { result, line } of runs) {
    assert.ok(
      line.startsWith(expectedPrefix),
      `stderr must start with ${JSON.stringify(expectedPrefix)}:\n${result.stderr}`,
    );
    for (const fragment of fragments) {
      assert.equal(
        line.includes(fragment),
        true,
        `stderr must name ${JSON.stringify(fragment)}:\n${result.stderr}`,
      );
    }
  }
  return runs;
}

function assertNoBootstrapHint(result, label) {
  assert.equal(
    result.stderr.includes(`${label} is missing`),
    false,
    `missing-record refusal must not fire for ${label}:\n${result.stderr}`,
  );
  assert.equal(
    result.stderr.includes('node scripts/screenshots.mjs --accept-environment-change'),
    false,
    `bootstrap command must not fire for ${label}:\n${result.stderr}`,
  );
  assert.equal(
    result.stderr.includes('--chrome-archive-revision'),
    false,
    `archive revision hint must not fire for ${label}:\n${result.stderr}`,
  );
  assert.equal(
    result.stderr.includes('--chrome-archive-sha256'),
    false,
    `archive checksum hint must not fire for ${label}:\n${result.stderr}`,
  );
  assert.equal(
    result.stderr.includes('cannot bootstrap the environment record without a browser'),
    false,
    `bootstrap path must not be reached for ${label}:\n${result.stderr}`,
  );
}

function runScreenshots(t, hook, args = [], { env = {}, preload = '' } = {}) {
  const temp = testTmpDir('aps-screenshots-test-');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  writeFileSync(path.join(temp, 'hooks.mjs'), hook);
  if (preload !== '') writeFileSync(path.join(temp, 'preload.mjs'), preload);
  writeFileSync(
    path.join(temp, 'register.mjs'),
    (preload === '' ? '' : "import './preload.mjs';\n") +
      "import { register } from 'node:module';\n" +
      "register(new URL('./hooks.mjs', import.meta.url));\n",
  );
  const register = pathToFileURL(path.join(temp, 'register.mjs')).href;
  const childEnv = { ...process.env };
  delete childEnv[ENVIRONMENT_FILE_ENV];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  const result = spawnSync(process.execPath, ['--import', register, script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error?.message}`);
  return result;
}

test('a missing puppeteer fails and leaves the committed images untouched', (t) => {
  const before = snapshotImages();
  const result = runScreenshots(t, MISSING_MODULE_HOOK);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /puppeteer is not installed/);
  assert.match(result.stderr, /NOT refreshed/);
  for (const { label } of images) {
    assert.match(result.stderr, new RegExp(`${label}: not refreshed`));
  }
  assert.match(result.stderr, /npm install --no-save puppeteer/);
  assert.match(result.stderr, /npx puppeteer browsers install chrome/);
  assert.deepEqual(snapshotImages(), before);
});

test('the deliberate skip exits 0 but reports each image timestamp', (t) => {
  const before = snapshotImages();
  const result = runScreenshots(t, MISSING_MODULE_HOOK, ['--allow-missing-puppeteer']);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /SKIPPED/);
  assert.match(result.stderr, /nothing was captured/);
  for (const { label } of images) {
    assert.match(result.stderr, new RegExp(`${label}: unchanged since `));
  }
  assert.deepEqual(snapshotImages(), before);
});

test('a broken puppeteer install fails with the underlying error', (t) => {
  const before = snapshotImages();
  const result = runScreenshots(t, BROKEN_INSTALL_HOOK);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /puppeteer is installed but failed to load/);
  assert.match(result.stderr, /simulated broken puppeteer install/);
  assert.match(result.stderr, /npm install --no-save puppeteer/);
  assert.deepEqual(snapshotImages(), before);
});

test('a missing approved-environment record refuses with the full bootstrap hint', (t) => {
  const beforeImages = snapshotImages();
  const missingFile = missingEnvironmentFile(t);
  const label = recordLabel(missingFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, [], {
    env: { [ENVIRONMENT_FILE_ENV]: missingFile },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.ok(
    lines.includes(`screenshots: ${label} is missing`),
    `stderr must name the selected missing record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(`  restore the committed record: git checkout -- ${label}`),
    `stderr must name the restore command for the selected record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(
      '  or bootstrap a new record on this host deliberately (recaptures every image),',
    ),
    result.stderr,
  );
  assert.ok(
    lines.includes(
      '    node scripts/screenshots.mjs --accept-environment-change ' +
        '--chrome-archive-revision=<digits> --chrome-archive-sha256=<64 lowercase hex>',
    ),
    `stderr must print the exact bootstrap command:\n${result.stderr}`,
  );
  assert.equal(existsSync(missingFile), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('--accept-environment-change lets a missing record reach bootstrap', (t) => {
  const beforeImages = snapshotImages();
  const missingFile = missingEnvironmentFile(t);
  const label = recordLabel(missingFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, ['--accept-environment-change'], {
    env: {
      [ENVIRONMENT_FILE_ENV]: missingFile,
      [CHROME_PATH_ENV]: undefined,
    },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /cannot bootstrap the environment record without a browser/);
  assert.match(result.stderr, /simulated bootstrap browser failure/);
  assert.equal(
    result.stderr.includes(`${label} is missing`),
    false,
    `missing-record refusal must not fire with --accept-environment-change:\n${result.stderr}`,
  );
  assert.equal(
    result.stderr.includes(`git checkout -- ${label}`),
    false,
    `missing-record restore hint must not fire with --accept-environment-change:\n${result.stderr}`,
  );
  assert.equal(existsSync(missingFile), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('an invalid approved-environment record refuses with the restore hint and custom label', (t) => {
  const beforeImages = snapshotImages();
  const invalidFile = invalidEnvironmentFile(t);
  const invalidText = readFileSync(invalidFile, 'utf8');
  const label = recordLabel(invalidFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, [], {
    env: { [ENVIRONMENT_FILE_ENV]: invalidFile },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.ok(
    lines.includes(`screenshots: ${label} is not a usable approved environment`),
    `stderr must name the selected invalid record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes('  the approved environment record must have schemaVersion 2'),
    `stderr must include the validation failure:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(
      '  restore the committed record; --accept-environment-change will not overwrite it',
    ),
    `stderr must print the invalid-record restore hint:\n${result.stderr}`,
  );
  assertNoBootstrapHint(result, label);
  assert.equal(readFileSync(invalidFile, 'utf8'), invalidText);
  assert.equal(existsSync(`${invalidFile}.tmp`), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('--accept-environment-change does not overwrite an invalid record', (t) => {
  const beforeImages = snapshotImages();
  const invalidFile = invalidEnvironmentFile(t);
  const invalidText = readFileSync(invalidFile, 'utf8');
  const label = recordLabel(invalidFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, ['--accept-environment-change'], {
    env: { [ENVIRONMENT_FILE_ENV]: invalidFile },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.ok(
    lines.includes(`screenshots: ${label} is not a usable approved environment`),
    `stderr must name the selected invalid record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes('  the approved environment record must have schemaVersion 2'),
    `stderr must include the validation failure:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(
      '  restore the committed record; --accept-environment-change will not overwrite it',
    ),
    `stderr must print the invalid-record restore hint:\n${result.stderr}`,
  );
  assertNoBootstrapHint(result, label);
  assert.equal(readFileSync(invalidFile, 'utf8'), invalidText);
  assert.equal(existsSync(`${invalidFile}.tmp`), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('an unreadable approved-environment record refuses with the custom label and error code', (t) => {
  const beforeImages = snapshotImages();
  const unreadableFile = unreadableEnvironmentFile(t);
  const unreadableText = readFileSync(unreadableFile, 'utf8');
  const label = recordLabel(unreadableFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, [], {
    env: { [ENVIRONMENT_FILE_ENV]: unreadableFile },
    preload: UNREADABLE_RECORD_PRELOAD,
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.ok(
    lines.includes(`screenshots: could not read ${label}`),
    `stderr must name the selected unreadable record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes('  EACCES'),
    `stderr must print the read error code:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(`  restore the committed record: git checkout -- ${label}`),
    `stderr must print the restore command for the selected record:\n${result.stderr}`,
  );
  assertNoBootstrapHint(result, label);
  assert.equal(readFileSync(unreadableFile, 'utf8'), unreadableText);
  assert.equal(existsSync(`${unreadableFile}.tmp`), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('--accept-environment-change does not overwrite an unreadable record', (t) => {
  const beforeImages = snapshotImages();
  const unreadableFile = unreadableEnvironmentFile(t);
  const unreadableText = readFileSync(unreadableFile, 'utf8');
  const label = recordLabel(unreadableFile);
  const beforeRecord = readFileSync(committedRecordFile, 'utf8');
  const result = runScreenshots(t, FAKE_PUPPETEER_HOOK, ['--accept-environment-change'], {
    env: { [ENVIRONMENT_FILE_ENV]: unreadableFile },
    preload: UNREADABLE_RECORD_PRELOAD,
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const lines = result.stderr.split('\n');
  assert.ok(
    lines.includes(`screenshots: could not read ${label}`),
    `stderr must name the selected unreadable record:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes('  EACCES'),
    `stderr must print the read error code:\n${result.stderr}`,
  );
  assert.ok(
    lines.includes(`  restore the committed record: git checkout -- ${label}`),
    `stderr must print the restore command for the selected record:\n${result.stderr}`,
  );
  assertNoBootstrapHint(result, label);
  assert.equal(readFileSync(unreadableFile, 'utf8'), unreadableText);
  assert.equal(existsSync(`${unreadableFile}.tmp`), false);
  assert.equal(readFileSync(committedRecordFile, 'utf8'), beforeRecord);
  assert.deepEqual(snapshotImages(), beforeImages);
});

test('blank APS_CAPTURE_ENVIRONMENT_FILE values refuse at the call site', (t) => {
  for (const value of ['', '   ']) {
    assertFixedResolverRefusal(
      t,
      value,
      'screenshots: APS_CAPTURE_ENVIRONMENT_FILE must name a file inside the repository',
    );
  }
});

test('out-of-repo APS_CAPTURE_ENVIRONMENT_FILE paths refuse at the call site', (t) => {
  const relative = path.join(
    '..',
    `.outside-capture-environment-${process.pid}-${Date.now()}.json`,
  );
  assert.equal(existsSync(path.resolve(repoRoot, relative)), false);
  assertFixedResolverRefusal(
    t,
    relative,
    `screenshots: APS_CAPTURE_ENVIRONMENT_FILE must stay inside the repository: ${relative}`,
  );
  assert.equal(existsSync(`${path.resolve(repoRoot, relative)}.tmp`), false);

  const outside = outsideTempDir(t);
  const absolute = path.join(outside, 'outside-capture-environment.json');
  assertFixedResolverRefusal(
    t,
    absolute,
    `screenshots: APS_CAPTURE_ENVIRONMENT_FILE must stay inside the repository: ${absolute}`,
  );
  assert.equal(existsSync(absolute), false);
  assert.equal(existsSync(`${absolute}.tmp`), false);

  const targetText = '{"schemaVersion": 2}\n';
  const target = path.join(outside, 'escape-target.json');
  writeFileSync(target, targetText);
  const link = environmentFileLink(t, 'escape', target);
  assertFixedResolverRefusal(
    t,
    link,
    `screenshots: APS_CAPTURE_ENVIRONMENT_FILE must stay inside the repository: ${link}`,
  );
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(target, 'utf8'), targetText);
  assert.equal(existsSync(`${link}.tmp`), false);
});

test('a directory APS_CAPTURE_ENVIRONMENT_FILE refuses at the call site', (t) => {
  const value = path.join('scripts', 'e2e');
  const directory = path.join(repoRoot, value);
  assert.equal(statSync(directory).isDirectory(), true);
  assertFixedResolverRefusal(
    t,
    value,
    `screenshots: APS_CAPTURE_ENVIRONMENT_FILE must name a file, not a directory: ${value}`,
  );
  assert.equal(existsSync(`${directory}.tmp`), false);
});

test('unresolvable APS_CAPTURE_ENVIRONMENT_FILE paths refuse at the call site', (t) => {
  const child = path.join(
    committedRecordFile,
    `nested-${process.pid}-${Date.now()}.json`,
  );
  assert.equal(existsSync(child), false);
  assertDynamicResolverRefusal(
    t,
    child,
    'screenshots: APS_CAPTURE_ENVIRONMENT_FILE cannot be resolved: ',
    ['ENOTDIR', child],
  );
  assert.equal(existsSync(`${child}.tmp`), false);

  const outside = outsideTempDir(t);
  const target = path.join(outside, 'missing-target.json');
  const link = environmentFileLink(t, 'dangling', target);
  assertDynamicResolverRefusal(
    t,
    link,
    `screenshots: APS_CAPTURE_ENVIRONMENT_FILE cannot be resolved at ${link}: `,
    ['ENOENT', link],
  );
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(`${link}.tmp`), false);
});

test('an unknown argument fails before Puppeteer is loaded', (t) => {
  const before = snapshotImages();
  const result = runScreenshots(t, MISSING_MODULE_HOOK, ['--allow-missing-pupeteer']);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /unknown argument "--allow-missing-pupeteer"/);
  assert.match(result.stderr, /usage: node scripts\/screenshots\.mjs/);
  assert.deepEqual(snapshotImages(), before);
});

test('a skipped run leaves no staging directory under docs/screenshots', (t) => {
  const result = runScreenshots(t, MISSING_MODULE_HOOK, ['--allow-missing-puppeteer']);

  assert.equal(result.status, 0);
  const entries = readdirSync(path.join(repoRoot, 'docs', 'screenshots'));
  assert.deepEqual(
    entries.filter((entry) => entry.startsWith(SCREENSHOT_STAGE_PREFIX)),
    [],
  );
});

test('screenshots capture writes only staged paths, then validates and publishes', () => {
  const source = readFileSync(script, 'utf8');
  const capturePaths = [
    ...source.matchAll(/captureStableShot\(page, ([^)]+)\)/g),
  ].map((match) => match[1].trim());

  assert.deepEqual(capturePaths, ['staged[route.name]']);
  const routeBlock = source.match(/const CAPTURE_ROUTES = Object\.freeze\(\[([\s\S]*?)\n\]\);/);
  assert.ok(routeBlock, 'the capture must route every shot through the route table');
  assert.equal(
    [...routeBlock[1].matchAll(/name: '[^']+'/g)].length,
    images.length,
    'every committed image needs one route',
  );

  const createIndex = source.indexOf('createScreenshotStage({ shotsDir, targets: COMMITTED_SHOTS })');
  const commitIndex = source.indexOf('commitScreenshots({');
  assert.ok(createIndex >= 0, 'the script must create a staging directory');
  assert.ok(commitIndex > createIndex, 'the script must publish through commitScreenshots');
  assert.match(source, /\['staging dir', removeStage\]/, 'cleanup must remove the staging dir');
  assert.ok(
    (source.match(/removeStage\(\)/g) ?? []).length >= 2,
    'both cleanup paths must remove the staging dir',
  );
});

test('screenshots capture removes the pinned fixture root on every exit', () => {
  const source = readFileSync(script, 'utf8');
  const daemonStep = source.indexOf("['terminal daemon', stopDaemon]");
  const demoRootStep = source.indexOf("['demo root', removeDemoRoot]");

  assert.ok(demoRootStep >= 0, 'cleanup must remove the pinned visible fixture root');
  assert.ok(
    daemonStep >= 0 && demoRootStep > daemonStep,
    'the daemon must stop before its fixture root is removed',
  );
  assert.match(
    source,
    /function removeTree\(dir\) \{\s*rmSync\(dir, \{ recursive: true, force: true, maxRetries: 3, retryDelay: 100 \}\);/,
    'removeTree must own the shared best-effort removal options',
  );
  assert.match(
    source,
    /function removeDemoRoot\(\) \{\s*if \(!fixtureLock\) return;\s*removeTree\(demoRoot\);/,
    'removeDemoRoot must only remove the root this run owns',
  );
  assert.ok(
    (source.match(/removeDemoRoot\(\)/g) ?? []).length >= 2,
    'both cleanup paths must remove the pinned fixture root',
  );
});

test('screenshots capture pins and reports its browser environment', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /from '\.\/e2e\/capture-environment\.mjs'/);
  assert.match(source, /args: \[\.\.\.CAPTURE_BROWSER_ARGS\]/);
  assert.match(source, /await browser\.version\(\)/);
  assert.match(source, /createCDPSession\(/);
  assert.match(source, /CSS\.getPlatformFontsForNode/);
  assert.match(source, /mergePlatformFonts/);
  assert.match(source, /FONT_PROBE_ATTRIBUTE/);
  assert.match(source, /DOM\.querySelectorAll/);
  assert.doesNotMatch(
    source,
    /selector: '\[data-testid="brand-title"\]'/,
    'the font probe must not sample only the brand title',
  );
  assert.match(source, /formatCaptureEnvironment\(/);
  assert.match(source, /SCREENSHOT_TERMINAL_COLS/);
  assert.match(source, /getAttribute\('data-cols'\)/);

  const probeIndex = source.indexOf('probePlatformFonts(page, context)');
  const environmentIndex = source.indexOf('console.log(formatCaptureEnvironment(environment))');
  const firstShotIndex = source.indexOf('captureStableShot(page,');
  assert.ok(probeIndex > 0, 'the capture must run the route font probe');
  assert.ok(probeIndex < environmentIndex, 'the font probe must finish before the environment is read');
  assert.ok(environmentIndex > 0, 'the capture must print its environment block');
  assert.ok(firstShotIndex > environmentIndex, 'the environment block must print before the first shot');
});

test('the font preflight covers every committed capture route', () => {
  const source = readFileSync(script, 'utf8');
  const block = source.match(/const CAPTURE_ROUTES = Object\.freeze\(\[([\s\S]*?)\n\]\);/);
  assert.ok(block, 'scripts/screenshots.mjs must define the capture route table');
  const names = [...block[1].matchAll(/name: '([^']+)'/g)].map((match) => match[1]);

  assert.deepEqual(names, [
    'board',
    'master',
    'request',
    'usage',
    'scorecards',
    'kb',
    'skills',
    'config',
    'wizard',
    'terminal',
    'help',
  ]);
  assert.match(source, /await route\.prepare\(page, context\)/);
  assert.match(source, /route\.prepare\(page, context, \{ probe: true \}\)/);
  assert.match(source, /await waitForCaptureFonts\(page\)/);
  assert.match(source, /mergePlatformFonts\(samples\)/);
  assert.match(source, /pathname\.endsWith\('\/seen'\)/);
  assert.match(source, /pathname\.endsWith\('\/harness-terminal\/ensure'\)/);

  const probeIndex = source.indexOf('probePlatformFonts(page, context)');
  const environmentIndex = source.indexOf(
    'const environment = await readCaptureEnvironment(page, platformFonts)',
  );
  assert.ok(probeIndex > 0, 'the preflight must run every route');
  assert.ok(
    probeIndex < environmentIndex,
    'the preflight must finish before the environment record is read',
  );
});

test('screenshots capture refuses an unapproved environment before the first shot', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /createCaptureFingerprint\(environment\)/);
  assert.match(source, /compareCaptureFingerprints\(approvedRecord, fingerprint\)/);
  assert.match(source, /describeEnvironmentMismatches\(/);
  assert.match(source, /guard\.acceptEnvironmentChange/);
  assert.match(source, /return \{ refused: true \}/);
  assert.match(source, /--accept-environment-change/);

  const compareIndex = source.indexOf('compareCaptureFingerprints(approvedRecord, fingerprint)');
  const refusalIndex = source.indexOf('return { refused: true }', compareIndex);
  const firstShotIndex = source.indexOf('captureStableShot(page,');
  const commitIndex = source.indexOf('commitScreenshots({');
  assert.match(source, /fingerprint\.fonts === null/, 'an unavailable probe must refuse');
  assert.ok(compareIndex > 0, 'the capture must compare the fingerprint');
  assert.ok(refusalIndex > compareIndex, 'a mismatch must refuse after the comparison');
  assert.ok(
    refusalIndex < firstShotIndex,
    'a refused environment must stop before the first shot is captured',
  );
  assert.ok(refusalIndex < commitIndex, 'a refused environment must never publish');
});

test('screenshots capture resolves the archive pin before the first shot', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /resolveChromeArchivePin\(/);
  assert.match(source, /fingerprint\.informational\.chromeArchive = archive\.archive/);
  assert.match(source, /--chrome-archive-revision/);
  assert.match(source, /--chrome-archive-sha256/);
  // The guard result is the one owner of the parsed flags: the accept path must
  // read the archive values from it, and argv must be parsed only once.
  assert.match(source, /revision: guard\.chromeArchiveRevision/);
  assert.match(source, /sha256: guard\.chromeArchiveSha256/);
  assert.equal(
    [...source.matchAll(/parseScreenshotArgs\(/g)].length,
    1,
    'scripts/screenshots.mjs must parse argv exactly once',
  );
  assert.match(source, /parsed: parsedArgs/);
  assert.doesNotMatch(source, /argv: process\.argv\.slice\(2\)/);

  const archiveIndex = source.indexOf('const archive = resolveChromeArchivePin({');
  const firstShotIndex = source.indexOf('captureStableShot(page,');
  assert.ok(archiveIndex > 0, 'an accept run must resolve the archive pin');
  assert.ok(
    archiveIndex < firstShotIndex,
    'the archive pin must resolve before the first shot is captured',
  );
});

test('screenshots capture resolves the pinned browser and passes its executablePath', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /from '\.\/e2e\/capture-chrome\.mjs'/);
  assert.match(source, /loadApprovedEnvironment\(\{ file: recordPath\.file \}\)/);
  assert.match(source, /resolveApprovedEnvironmentFile\(\{ root \}\)/);
  assert.match(source, /resolveCaptureChrome\(/);
  assert.match(source, /process\.env\[CHROME_PATH_ENV\]/);
  assert.match(source, /chromeInstallCommand\(approvedRecord\?\.chromeVersion\)/);
  assert.match(source, /executablePath,/);

  const launchIndex = source.indexOf('puppeteer.launch({');
  const executableIndex = source.indexOf('executablePath,');
  assert.ok(launchIndex > 0, 'the capture must launch Puppeteer');
  assert.ok(executableIndex > launchIndex, 'the launch must use the resolved executable');
});

test('screenshots capture rewrites the record only after a successful publish', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(
    source,
    /writeApprovedEnvironment\(outcome\.fingerprint, \{ file: recordPath\.file \}\)/,
  );
  assert.match(
    source,
    /describeApprovedEnvironmentFailure\(approvedEnvironment, \{\s*label: recordPath\.label,/,
  );

  const commitIndex = source.indexOf('commitScreenshots({');
  const wroteIndex = source.indexOf('for (const shot of COMMITTED_SHOTS)');
  const writeIndex = source.indexOf(
    'writeApprovedEnvironment(outcome.fingerprint, { file: recordPath.file })',
  );
  assert.ok(commitIndex > 0, 'the capture must publish through commitScreenshots');
  assert.ok(wroteIndex > commitIndex, 'the wrote lines follow the publish');
  assert.ok(writeIndex > wroteIndex, 'the record write follows the published image set');
});

function appBoardColumns() {
  const source = readFileSync(path.join(repoRoot, 'src', 'web', 'src', 'types.ts'), 'utf8');
  const block = source.match(/export const COLUMNS: readonly Column\[\] = \[([\s\S]*?)\];/);
  assert.ok(block, 'src/web/src/types.ts must define the COLUMNS array');
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

test('the board wait counts exactly the six lane wrappers', () => {
  const source = readFileSync(script, 'utf8');

  assert.deepEqual(
    boardColumnProblems({
      columns: appBoardColumns(),
      laneIds: [...BOARD_COLUMN_LANES],
      laneSelector: BOARD_COLUMN_SELECTOR,
      modules: productionWebModules(),
    }),
    [],
    'the lane selector and Board templates must keep the capture contract',
  );
  assert.match(source, /from '\.\/e2e\/board-columns\.mjs'/);
  assert.match(source, /BOARD_COLUMN_SELECTOR/);
  assert.match(source, /BOARD_COLUMN_LANES\.length/);
  assert.doesNotMatch(source, /\[data-testid\^="column-"\]/);
  assert.doesNotMatch(source, /column-handle-/);
});

test('screenshots capture compares staged bytes and supports --check-unchanged', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /compareScreenshotHashes\(\{ targets \}\)/);
  assert.match(source, /describeScreenshotHashReport\(comparisons\)/);
  assert.match(source, /screenshotHashProblems\(comparisons\)/);
  assert.match(source, /guard\.checkUnchanged/);
  assert.match(source, /process\.exitCode = 1/);
  assert.match(source, /screenshots: nothing was written \(--check-unchanged\)\./);

  const compareIndex = source.indexOf('compareScreenshotHashes({ targets })');
  const commitIndex = source.indexOf('commitScreenshots({');
  assert.ok(compareIndex > 0, 'the capture must compare staged hashes');
  assert.ok(compareIndex < commitIndex, 'the hash report must run before a publish');
});

test('the README documents the capture environment and check mode', () => {
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const record = JSON.parse(
    readFileSync(path.join(repoRoot, 'scripts', 'e2e', 'capture-environment.json'), 'utf8'),
  );

  assert.match(readme, /--check-unchanged/);
  assert.match(readme, /platform fonts/);
  assert.match(readme, /Chrome build/);
  assert.match(readme, /--accept-environment-change/);
  assert.match(readme, /capture-environment\.json/);
  assert.match(readme, /install-capture-chrome\.mjs/);
  assert.match(readme, /node scripts\/e2e\/install-capture-chrome\.mjs --verify/);
  assert.doesNotMatch(
    readme,
    /apt-get install[^\n]*fonts-dejavu/,
    'the install command must not require a host font package',
  );
  assert.match(readme, /Noto Sans Symbols 2/);
  assert.match(readme, /Noto Sans Math/);
  assert.ok(
    record.fonts.includes('Inter Variable'),
    'the record must name the bundled app family',
  );
  for (const family of record.fonts) {
    const familyIndex = readme.indexOf(family);
    assert.ok(familyIndex >= 0, `the README must name the recorded font family "${family}"`);
    if (family === 'Inter Variable') continue;
    const nearby = readme.slice(Math.max(0, familyIndex - 400), familyIndex + 400);
    assert.match(
      nearby,
      /fallback|monospace|mono|glyph/i,
      `the README must explain why "${family}" renders captured text`,
    );
  }
});

test('the committed environment record is the documented pin', () => {
  const recordPath = path.join(repoRoot, 'scripts', 'e2e', 'capture-environment.json');
  const text = readFileSync(recordPath, 'utf8');
  const record = parseCaptureEnvironmentRecord(text);

  assert.equal(record.schemaVersion, 2);
  assert.match(record.chromeVersion, /^\d+\.\d+\.\d+\.\d+$/);
  assert.equal(record.platform, 'linux');
  assert.equal(record.arch, 'x64');
  assert.deepEqual(record.viewport, { width: 1440, height: 950, deviceScaleFactor: 2 });
  assert.deepEqual(record.flags, [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--lang=en-US',
  ]);
  assert.ok(record.fonts.length > 0, 'the record must pin at least one font family');
  assert.ok(
    record.fonts.includes('Inter Variable'),
    'the record must name the bundled UI font',
  );
  assert.equal(
    record.fonts.some((family) => /dejavu/i.test(family)),
    false,
    'the record must not depend on a host DejaVu family',
  );
  assert.deepEqual(
    record.informational.fontPackages,
    [],
    'no host font package is part of the capture contract',
  );
  assert.match(record.informational.chromeArchive.revision, /^\d+$/);
  assert.match(record.informational.chromeArchive.sha256, /^[0-9a-f]{64}$/);

  const values = [];
  const walk = (value) => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(record);
  for (const value of values) {
    assert.equal(value.includes('/'), false, `record value contains a path: ${value}`);
    assert.equal(value.includes('\\'), false, `record value contains a path: ${value}`);
    assert.doesNotMatch(value, /@/, `record value looks like an identifier: ${value}`);
  }

  const archiveUrl = chromeDownloadUrl(record.chromeVersion, record.platform, record.arch);
  assert.ok(archiveUrl, 'the record must map to a Chrome for Testing archive');
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.ok(
    readme.includes(record.chromeVersion),
    'the README must name the pinned Chrome build recorded in the JSON',
  );
  assert.ok(
    readme.includes(record.informational.chromeArchive.revision),
    'the README must name the recorded Chrome revision',
  );
  assert.ok(
    readme.includes(record.informational.chromeArchive.sha256),
    'the README must name the recorded Chrome archive checksum',
  );
  assert.ok(
    readme.includes(archiveUrl),
    'the README must name the recorded Chrome archive URL',
  );
});

function productionWebSource() {
  const webRoot = path.join(repoRoot, 'src', 'web', 'src');
  const files = readdirSync(webRoot, { recursive: true }).filter(
    (file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'),
  );
  return files.map((file) => readFileSync(path.join(webRoot, file), 'utf8')).join('\n');
}

function productionWebModules() {
  const webRoot = path.join(repoRoot, 'src', 'web', 'src');
  const files = readdirSync(webRoot, { recursive: true }).filter(
    (file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'),
  );
  return files.map((file) => ({
    file: file.split(path.sep).join('/'),
    source: readFileSync(path.join(webRoot, file), 'utf8'),
  }));
}

function uniqueMatches(source, pattern) {
  return [...new Set([...source.matchAll(pattern)].map((match) => match[1]))];
}

function hooksUsedByCapture(source) {
  return uniqueMatches(source, /data-testid(?:[\^$*]?=)"([^"]+)"/g);
}

function helpSlugsUsedByCapture(source) {
  return [
    ...new Set([
      ...uniqueMatches(source, /data-slug="([^"]+)"/g),
      ...uniqueMatches(source, /HELP_SLUG\s*=\s*'([^']+)'/g),
    ]),
  ].filter((slug) => !slug.includes('${'));
}

test('screenshots capture locates elements through data-testid hooks that exist in the SPA', () => {
  const source = readFileSync(script, 'utf8');
  const hooks = hooksUsedByCapture(source);

  assert.ok(
    hooks.length >= 18,
    `expected at least 18 data-testid hooks in the capture, found ${hooks.length}`,
  );

  const web = productionWebSource();
  for (const hook of hooks) {
    const present =
      web.includes(`data-testid="${hook}"`) ||
      web.includes(`testId="${hook}"`) ||
      web.includes('data-testid={`' + hook);
    assert.ok(
      present,
      `screenshots uses data-testid "${hook}" but no production web component defines it; ` +
        'add the attribute or update the capture',
    );
  }
});

test('the capture selectors satisfy the mounted-UI contract', () => {
  const problems = collectScreenshotContractProblems({
    captureSource: readFileSync(script, 'utf8'),
    modules: productionWebModules(),
    columns: appBoardColumns(),
    laneIds: [...BOARD_COLUMN_LANES],
    laneSelector: BOARD_COLUMN_SELECTOR,
  });

  assert.deepEqual(
    problems,
    [],
    'every capture locator must be exact, single-owner, correctly scoped, and thread/lane-stable',
  );
});

test('the request capture shows the harness terminal transcript', () => {
  const source = readFileSync(script, 'utf8');
  const start = source.indexOf("'request drawer'");
  const end = source.indexOf('page=usage');
  assert.ok(start > 0 && end > start, 'the request capture must open the request route');
  const step = source.slice(start, end);

  assert.match(step, /data-testid="request-harness-terminal"/);
  assert.match(step, /data-phase="exited"/);
  assert.match(step, /data-view="transcript"/);
  assert.match(step, /data-testid="request-transcript-toggle"/);
  assert.match(step, /aria-pressed/);
  assert.match(step, /SEED_REQUEST_MESSAGE/);
  assert.doesNotMatch(step, /data-testid="chat-panel"/);

  const terminal = readFileSync(
    path.join(repoRoot, 'src', 'web', 'src', 'RequestHarnessTerminal.tsx'),
    'utf8',
  );
  assert.match(terminal, /data-testid="request-harness-terminal"/);
  assert.match(terminal, /data-phase=\{phase\}/);
  assert.match(terminal, /data-view=/);
});

test('screenshots capture opens Help pages through slugs that exist in the manifest', () => {
  const source = readFileSync(script, 'utf8');
  const slugs = helpSlugsUsedByCapture(source);

  assert.ok(slugs.length >= 1, 'expected at least one Help slug in the capture');
  const manifest = readFileSync(
    path.join(repoRoot, 'src', 'server', 'src', 'docs', 'manifest.ts'),
    'utf8',
  );
  for (const slug of slugs) {
    assert.ok(
      manifest.includes(`slug: '${slug}'`) || manifest.includes(`slug: "${slug}"`),
      `screenshots uses Help slug "${slug}" but the Help manifest does not define it`,
    );
  }
});

test('screenshots capture checks build freshness before importing the built server', () => {
  const source = readFileSync(script, 'utf8');
  const guard = source.indexOf('resolvePuppeteer({');
  const freshness = source.indexOf('checkBuildFreshness({ root })');
  const builtImport = source.indexOf("'src', 'server', 'dist', 'db.js'");

  assert.ok(guard >= 0, 'screenshots must resolve Puppeteer first');
  assert.ok(freshness >= 0, 'screenshots must check build freshness');
  assert.ok(builtImport >= 0, 'screenshots must import the built server modules');
  assert.ok(guard < freshness, 'the Puppeteer guard must run before the build check');
  assert.ok(
    freshness < builtImport,
    'the build check must run before importing built server modules',
  );
  assert.match(source, /from '\.\/e2e\/build-freshness\.mjs'/);
});

function readmeCaptureProblems(readme, expectedLabels) {
  const blocks = readme
    .split(/\n\s*\n/)
    .filter((block) => block.includes('`node scripts/screenshots.mjs`'));
  if (blocks.length !== 1) {
    return [
      `README must have exactly one paragraph documenting \`node scripts/screenshots.mjs\`; ` +
        `found ${blocks.length}`,
    ];
  }

  const paragraph = blocks[0];
  const problems = [];
  const count = paragraph.match(/\b\d+\s+(?:committed\s+)?(?:captures?|screenshots?)\b/);
  if (count) {
    problems.push(
      `README screenshot paragraph must not hardcode a capture count ("${count[0]}"); ` +
        'say "every committed capture" instead',
    );
  }

  const found = [
    ...new Set(
      [...paragraph.matchAll(/`(?:docs\/screenshots\/)?([A-Za-z0-9._-]+\.png)`/g)].map(
        (match) => `docs/screenshots/${match[1]}`,
      ),
    ),
  ];
  for (const label of expectedLabels) {
    if (!found.includes(label)) {
      problems.push(`README screenshot paragraph does not name ${label}`);
    }
  }
  for (const label of found) {
    if (!expectedLabels.includes(label)) {
      problems.push(`README screenshot paragraph names ${label}, which is not a capture`);
    }
  }

  const expectedOrder = expectedLabels.filter((label) => found.includes(label));
  const foundOrder = found.filter((label) => expectedLabels.includes(label));
  if (foundOrder.join() !== expectedOrder.join()) {
    problems.push(
      'README screenshot paragraph must name captures in capture order: ' +
        expectedOrder.map((label) => path.basename(label)).join(', '),
    );
  }
  return problems;
}

test('the README screenshot paragraph names every capture in capture order', () => {
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

  assert.deepEqual(readmeCaptureProblems(readme, captureLabels), []);
});

test('the README capture-list guard rejects stale screenshot prose', () => {
  const stale = [
    '`node scripts/screenshots.mjs` rebuilds',
    '`docs/screenshots/board.png`, `docs/screenshots/master.png`, and',
    '`docs/screenshots/help-getting-started.png` from a staged temp board.',
  ].join('\n');
  const staleProblems = readmeCaptureProblems(stale, captureLabels);
  assert.ok(
    staleProblems.some((problem) => problem.includes('docs/screenshots/request.png')),
    'the stale three-capture paragraph must report the missing captures',
  );

  const reorderedLabels = [captureLabels[1], captureLabels[0], ...captureLabels.slice(2)];
  const reordered = [
    '`node scripts/screenshots.mjs` rebuilds',
    reorderedLabels.map((label) => `\`${path.basename(label)}\``).join(', '),
  ].join(' ');
  const reorderedProblems = readmeCaptureProblems(reordered, captureLabels);
  assert.ok(
    reorderedProblems.some((problem) => problem.includes('capture order')),
    'a paragraph that names every capture out of order must be reported',
  );

  const counted = `\`node scripts/screenshots.mjs\` rebuilds all 11 captures: ${captureLabels
    .map((label) => `\`${path.basename(label)}\``)
    .join(', ')}.`;
  const countProblems = readmeCaptureProblems(counted, captureLabels);
  assert.equal(countProblems.length, 1, 'a hardcoded count must be the only problem');
  assert.match(countProblems[0], /must not hardcode a capture count/);
});

test('every committed screenshot is referenced by the README in capture order', () => {
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const committed = readdirSync(path.join(repoRoot, 'docs', 'screenshots'))
    .filter((file) => file.endsWith('.png'))
    .sort();
  const expected = images.map(({ label }) => path.basename(label)).sort();

  assert.deepEqual(
    committed,
    expected,
    'docs/screenshots must contain exactly the capture output images',
  );

  let previous = -1;
  for (const { label } of images) {
    const index = readme.indexOf(label);
    assert.ok(index >= 0, `README does not reference ${label}`);
    assert.ok(index > previous, `README must reference ${label} in the documented order`);
    previous = index;
  }
});

test('screenshots capture sweeps stale screenshot artifacts before capturing', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /from '\.\/e2e\/screenshot-siblings\.mjs'/);
  assert.doesNotMatch(source, /ScreenshotStages/, 'the dead stages sweep must stay gone');
  const calls = [...source.matchAll(/sweepStaleScreenshotSiblings\(/g)];
  assert.equal(calls.length, 1, 'expected one stale-artifact sweep call');

  const freshness = source.indexOf('const freshness = checkBuildFreshness({ root })');
  const sweep = source.indexOf('sweepStaleScreenshotSiblings({');
  const capture = source.indexOf('async function capture()');
  assert.ok(freshness >= 0, 'screenshots must check build freshness');
  assert.ok(sweep > freshness, 'the artifact sweep must follow the build check');
  assert.ok(sweep < capture, 'the artifact sweep must run before capture()');

  const call = source.slice(sweep, sweep + 400);
  assert.match(
    call,
    /destinations:\s*COMMITTED_SHOTS\.map\(\(\{ file \}\) => file\)/,
    'the sweep must use the committed screenshot destinations',
  );
});

test('screenshots capture finds staged cards by request id, not title copy', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /data-request-id/);
  assert.match(source, /request-card/);
  assert.doesNotMatch(source, /board card \$\{title\}/);
  assert.doesNotMatch(source, /for \(const title of \[/);
});

test('screenshots capture pins one fixture clock and deterministic ids', () => {
  const source = readFileSync(script, 'utf8');
  const seedStart = source.indexOf('function seed() {');
  const seedEnd = source.indexOf('function writeConfig()');

  assert.ok(seedStart >= 0, 'the capture must keep a seed() function');
  assert.ok(seedEnd > seedStart, 'writeConfig() must follow seed() so the guard can scope it');
  const seedBody = source.slice(seedStart, seedEnd);
  assert.doesNotMatch(
    seedBody,
    /Date\.now\(/,
    'seed() must read the pinned fixture clock, not the wall clock',
  );
  assert.doesNotMatch(
    source,
    /randomUUID\(/,
    'the capture must derive fixture ids from stable labels, not a fresh UUID',
  );
  assert.match(
    source,
    /import \{ fixtureId \} from '\.\/e2e\/fixture-id\.mjs';/,
    'the capture must import the stable id helper',
  );
  assert.match(seedBody, /fixtureId\(/, 'the seed must use fixtureId()');
  assert.match(
    source,
    /import \{[^}]*\bPINNED_NOW\b[^}]*\} from '\.\/e2e\/pinned-clock\.mjs';/,
    'the capture must import the shared fixture clock',
  );
  assert.match(source, /const now = PINNED_NOW;/, 'the seed clock must come from PINNED_NOW');
  assert.match(
    source,
    /page\.evaluateOnNewDocument\(installPinnedDate, PINNED_NOW\)/,
    'the capture page must install the pinned clock before the app loads',
  );
  assert.match(
    source,
    /\['--import', pinnedClockPreload, appPath\]/,
    'the spawned server must load the pinned-clock preload',
  );
});

test('screenshots capture does not click or scan visible body copy', () => {
  const source = readFileSync(script, 'utf8');

  assert.doesNotMatch(source, /\b(?:hasText|clickText)\s*\(/);
  assert.doesNotMatch(source, /document\.body/);
  assert.doesNotMatch(source, /Rendering diagram/);
  assert.doesNotMatch(source, /HELP_FENCE_MARKERS/);
  assert.doesNotMatch(
    source,
    /\[aria-label=/,
    'screenshots must locate elements through data-testid or data-slug, not aria-label',
  );
});

test('screenshots capture freezes paint before every shot through one wrapper', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(
    source,
    /import \{ captureStableShot \} from '\.\/e2e\/screenshot-stability\.mjs';/,
    'the capture must import the stability wrapper',
  );

  const start = source.indexOf('async function capture()');
  const end = source.indexOf('\nconst deadline', start);
  assert.ok(start >= 0, 'the capture function must exist');
  assert.ok(end > start, 'the capture function must end before the deadline');

  const body = source.slice(start, end);
  assert.match(
    body,
    /for \(const route of CAPTURE_ROUTES\) \{[\s\S]*?await captureStableShot\(page, staged\[route\.name\]\);/,
    'every committed capture must go through the wrapper from the route table',
  );
  assert.equal(
    [...body.matchAll(/await captureStableShot\(/g)].length,
    1,
    'the route loop must be the only capture path',
  );
  assert.doesNotMatch(body, /page\.screenshot\(/, 'raw screenshots bypass the paint freeze');
});

test('screenshots capture starts its own daemon and proves the persistent backend', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(
    source,
    /'src', 'server', 'dist', 'terminal', 'daemon-main\.js'/,
    'the capture must start the built terminal daemon',
  );
  assert.match(source, /existsSync\(daemonPath\)/);
  assert.match(
    source,
    /status\.available === true && status\.persistent === true/,
    'the capture must wait for a reachable daemon backend',
  );
  assert.match(
    source,
    /message\.t === 'ready'/,
    'the capture must wait for the daemon attach before sending input',
  );
  assert.match(
    source,
    /terminal-persistence/,
    'the capture must assert the daemon-backed status line',
  );
  const persistentProof = source.indexOf(
    "log: 'terminal screenshot: persistent daemon backend'",
  );
  const terminalStatus = source.indexOf('terminal-persistence');
  const proofWrite = source.indexOf('if (route.log) console.log(route.log);');
  const terminalShot = source.indexOf('captureStableShot(page, staged[route.name])');
  assert.ok(persistentProof > terminalStatus, 'the proof must follow the persistent status');
  assert.ok(proofWrite > persistentProof, 'the route log must be emitted by the capture loop');
  assert.ok(terminalShot > proofWrite, 'the proof must precede the terminal capture');
  assert.match(
    source,
    /\['terminal daemon', stopDaemon\]/,
    'cleanup must stop the daemon',
  );
  assert.match(source, /daemon\.kill\('SIGKILL'\)/, 'the force path must kill the daemon');
});

test('screenshots capture validates daemon pins before staging and shares one env', () => {
  const source = readFileSync(script, 'utf8');
  const guard = source.indexOf('assertScreenshotTerminalPins(pins, dataDir)');
  assert.ok(guard >= 0, 'the capture must validate the daemon pins before staging');
  for (const marker of [
    'rmSync(demoRoot, { recursive: true, force: true });',
    'mkdirSync(terminalCwd, { recursive: true });',
    'const seeded = seed();',
    '  writeConfig();',
    'mkdirSync(shotsDir, { recursive: true });',
  ]) {
    const index = source.indexOf(marker);
    assert.ok(index >= 0, `expected staging call ${marker}`);
    assert.ok(guard < index, `terminal pin validation must run before ${marker}`);
  }
  assert.match(source, /const childEnv = buildPinnedEnv\(process\.env, pins\)/);
  const daemonStart = source.indexOf('daemon = startDaemon(childEnv)');
  const serverStart = source.indexOf('server = startServer(childEnv)');
  assert.ok(daemonStart >= 0, 'the daemon must start from the shared pinned env');
  assert.ok(serverStart >= 0, 'the brain must start from the shared pinned env');
  assert.ok(daemonStart < serverStart, 'the daemon must start before the brain');
  assert.doesNotMatch(source, /env: buildPinnedEnv\(process\.env, pins\)/, 'child spawns must reuse the validated env');
  const waitForTerminal = source.indexOf('await waitForTerminal(base)');
  const stageTerminal = source.indexOf('await stageTerminal(base, port)');
  const launch = source.indexOf('browser = await puppeteer.launch');
  assert.ok(waitForTerminal >= 0 && stageTerminal >= 0 && launch >= 0);
  assert.ok(waitForTerminal < stageTerminal, 'terminal readiness must precede staging');
  assert.ok(stageTerminal < launch, 'terminal staging must precede the browser capture');
});

test('the visible screenshot fixture paths are pinned and independent of TMPDIR', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(
    source,
    /import \{[^}]*SCREENSHOT_FIXTURE_PATHS[^}]*\} from '\.\/e2e\/screenshot-fixtures\.mjs';/,
    'the capture must import the pinned fixture paths',
  );
  assert.match(
    source,
    /const \{ demoRoot, pluginsDir, terminalCwd \} = SCREENSHOT_FIXTURE_PATHS;/,
    'the visible paths must come from the pinned fixture module',
  );
  assert.doesNotMatch(
    source,
    /const demoRoot = [^\n]*(?:os\.tmpdir|tmpdir\(|process\.env|TMPDIR)/,
    'the visible fixture root must not inherit the host temp dir',
  );
  assert.match(source, /mkdirSync\(terminalCwd, \{ recursive: true \}\);/);
  assert.match(source, /mkdirSync\(pluginsDir, \{ recursive: true \}\);/);
});

test('the capture lock is acquired before the shared fixture root is removed', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(
    source,
    /import \{\s*acquireScreenshotLock,\s*formatLockHeldLines,\s*releaseScreenshotLock,\s*\} from '\.\/e2e\/screenshot-lock\.mjs';/,
    'the capture must import the lock policy',
  );
  assert.match(source, /lockPath: SCREENSHOT_FIXTURE_LOCK,/);
  assert.doesNotMatch(
    source,
    /\/tmp\/aps-screenshots-demo\.lock/,
    'the lock path must come from the pinned fixture module',
  );
  assert.doesNotMatch(source, /unlinkSync\(/, 'only the lock module may remove a lock file');

  const captureStart = source.indexOf('async function capture()');
  const acquireIndex = source.indexOf('acquireScreenshotLock({');
  const removalIndex = source.indexOf('rmSync(demoRoot');
  assert.ok(captureStart >= 0, 'the script must define capture()');
  assert.ok(acquireIndex >= 0, 'the capture must acquire the fixture lock');
  assert.ok(removalIndex >= 0, 'the capture must remove the shared fixture root');
  assert.ok(acquireIndex > captureStart, 'the lock must be acquired inside capture()');
  assert.ok(acquireIndex < removalIndex, 'the lock must be acquired before rmSync(demoRoot)');
  assert.equal(
    (source.match(/acquireScreenshotLock\(/g) ?? []).length,
    1,
    'only capture() may acquire the lock',
  );

  const refusalIndex = source.indexOf('for (const line of formatLockHeldLines(acquired))');
  assert.ok(refusalIndex > acquireIndex, 'a held lock must print its holder');
  assert.ok(refusalIndex < removalIndex, 'a held lock must refuse before the fixture root changes');
  assert.match(source, /return \{ refused: true \};/);

  const cleanupBlock = source.match(/const steps = \[([\s\S]*?)\n {2}\];/);
  assert.ok(cleanupBlock, 'cleanup() must list its steps');
  const stageStep = cleanupBlock[1].indexOf("['staging dir', removeStage]");
  const lockStep = cleanupBlock[1].indexOf("['fixture lock', releaseFixtureLock]");
  assert.ok(stageStep >= 0 && lockStep >= 0, 'cleanup must remove staging and release the lock');
  assert.ok(lockStep > stageStep, 'the lock must outlive every teardown step that reads the root');

  assert.match(source, /if \(current\) releaseScreenshotLock\(current\);/);
  const forcedBlock = source.match(/function forceCleanup\(\) \{([\s\S]*?)\n\}/);
  assert.ok(forcedBlock, 'the script must define forceCleanup()');
  assert.match(forcedBlock[1], /releaseFixtureLock\(\);/, 'the forced path must release the lock');
});

test('the capture checks fixture root space before any staging, lock, or sweep', () => {
  const source = readFileSync(script, 'utf8');
  const read = source.indexOf('const fixtureSpace = readFixtureRootSpace(demoRoot);');
  const describe = source.indexOf(
    'describeFixtureRootSpace({ root: demoRoot, space: fixtureSpace })',
  );
  const sweep = source.indexOf('sweepStaleScreenshotSiblings({');
  const temp = source.indexOf("mkdtempSync(path.join(os.tmpdir(), 'aps-screenshots-'))");
  const captureStart = source.indexOf('async function capture()');
  const acquire = source.indexOf('acquireScreenshotLock({');
  const destructive = source.indexOf('rmSync(demoRoot');

  assert.ok(read >= 0, 'the capture must read the fixture root space');
  assert.ok(describe > read, 'the refusal lines must follow the space read');
  for (const [label, index] of [
    ['the stale-staging sweep', sweep],
    ['the hidden temp tree', temp],
    ['capture()', captureStart],
    ['the shared-root lock', acquire],
    ['rmSync(demoRoot)', destructive],
  ]) {
    assert.ok(index >= 0, `expected ${label}`);
    assert.ok(read < index, `the space check must run before ${label}`);
  }
  assert.equal(
    (source.match(/readFixtureRootSpace\(/g) ?? []).length,
    1,
    'only one read may own the fixture-space check',
  );
  assert.equal(
    (source.match(/rmSync\(demoRoot/g) ?? []).length,
    1,
    'the destructive removal must stay single',
  );
  const refusal = source.slice(read, sweep);
  assert.match(refusal, /for \(const line of spaceProblems\) console\.error\(line\);/);
  assert.match(refusal, /process\.exit\(1\);/);
  assert.doesNotMatch(
    refusal,
    /process\.exitCode/,
    'a module-scope refusal must exit before cleanup starts',
  );
});
