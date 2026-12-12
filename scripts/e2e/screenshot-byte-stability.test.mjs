import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALLOW_MISSING_PUPPETEER, CHECK_UNCHANGED, OUTPUT_DIR } from './puppeteer.mjs';
import {
  buildByteStabilityCaptureArgs,
  buildByteStabilityCaptureEnv,
  classifyByteStabilityRun,
  compareCaptureHashes,
  evaluateByteStabilityRuns,
  formatByteStabilityReport,
  parseByteStabilityArgs,
  PUPPETEER_SKIP_PREFIX,
  STABILITY_RUNS,
} from './screenshot-byte-stability.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

const firstHashes = { 'board.png': HASH_A, 'kb.png': HASH_B };
const secondHashes = { 'board.png': HASH_A, 'kb.png': HASH_B };

function capturedRun(hashes = firstHashes) {
  return { status: 0, signal: null, stdout: '', stderr: '', hashes };
}

const skippedRun = {
  status: 0,
  signal: null,
  stdout: '',
  stderr: `${PUPPETEER_SKIP_PREFIX}, so nothing was captured.\n`,
  hashes: {},
};
const failedRun = {
  status: 1,
  signal: null,
  stdout: 'screenshots: capture hash report\n',
  stderr: 'screenshots: capture failed: boom\n',
  hashes: {},
};
const unprovenRun = {
  status: 0,
  signal: null,
  stdout: '',
  stderr: 'screenshots: capture environment\n',
  hashes: {},
};

test('byte-stability args accept only the deliberate Puppeteer opt-out', () => {
  assert.deepEqual(parseByteStabilityArgs([]), { ok: true, allowMissing: false });
  assert.deepEqual(parseByteStabilityArgs([ALLOW_MISSING_PUPPETEER]), {
    ok: true,
    allowMissing: true,
  });

  const repeated = parseByteStabilityArgs([
    ALLOW_MISSING_PUPPETEER,
    ALLOW_MISSING_PUPPETEER,
  ]);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.exitCode, 1);
  assert.match(repeated.lines.join('\n'), /given more than once/);

  const unknown = parseByteStabilityArgs([CHECK_UNCHANGED]);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.lines.join('\n'), /unknown argument "--check-unchanged"/);
  assert.match(unknown.lines.join('\n'), /usage: node scripts\/screenshot-byte-stability\.mjs/);
});

test('byte-stability builds a verification capture into the supplied directory', () => {
  const outputDir = '/tmp/aps-byte-stability/run-1';

  assert.deepEqual(buildByteStabilityCaptureArgs({ outputDir }), [
    `${OUTPUT_DIR}=${outputDir}`,
  ]);
  assert.deepEqual(buildByteStabilityCaptureArgs({ outputDir, allowMissing: true }), [
    `${OUTPUT_DIR}=${outputDir}`,
    ALLOW_MISSING_PUPPETEER,
  ]);
  assert.throws(() => buildByteStabilityCaptureArgs({}), /outputDir/);
  assert.throws(() => buildByteStabilityCaptureArgs({ outputDir: '' }), /outputDir/);
});

test('byte-stability gives each capture its own TMPDIR without mutating the host env', () => {
  const hostEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/aps-byte-stability/home',
    TMPDIR: '/host/tmp',
  };

  const first = buildByteStabilityCaptureEnv({
    hostEnv,
    runTemp: '/tmp/aps-byte-stability/tmp-1',
  });
  const second = buildByteStabilityCaptureEnv({
    hostEnv,
    runTemp: '/tmp/aps-byte-stability/tmp-2',
  });

  assert.notEqual(first, hostEnv);
  assert.deepEqual(hostEnv, {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/aps-byte-stability/home',
    TMPDIR: '/host/tmp',
  });
  assert.equal(first.PATH, hostEnv.PATH);
  assert.equal(first.HOME, hostEnv.HOME);
  assert.equal(first.TMPDIR, '/tmp/aps-byte-stability/tmp-1');
  assert.equal(second.TMPDIR, '/tmp/aps-byte-stability/tmp-2');
  assert.notEqual(first.TMPDIR, second.TMPDIR);

  assert.throws(() => buildByteStabilityCaptureEnv(), /hostEnv/);
  assert.throws(
    () => buildByteStabilityCaptureEnv({ hostEnv: [], runTemp: '/tmp/run' }),
    /hostEnv/,
  );
  assert.throws(
    () => buildByteStabilityCaptureEnv({ hostEnv, runTemp: '' }),
    /runTemp/,
  );
  assert.throws(
    () => buildByteStabilityCaptureEnv({ hostEnv, runTemp: 'relative/tmp' }),
    /absolute/,
  );
});

test('byte-stability classifies captured, skipped, failed, and unproven runs', () => {
  assert.deepEqual(classifyByteStabilityRun(capturedRun()), {
    kind: 'captured',
    fileCount: 2,
  });
  assert.deepEqual(classifyByteStabilityRun(skippedRun, { allowMissing: true }), {
    kind: 'skipped',
  });

  const skippedWithoutOptOut = classifyByteStabilityRun(skippedRun);
  assert.equal(skippedWithoutOptOut.kind, 'failed');
  assert.match(skippedWithoutOptOut.detail, /puppeteer is missing/);

  const failed = classifyByteStabilityRun(failedRun);
  assert.equal(failed.kind, 'failed');
  assert.match(failed.detail, /exited 1/);

  const unproven = classifyByteStabilityRun(unprovenRun);
  assert.equal(unproven.kind, 'unproven');
  assert.match(unproven.detail, /without writing any captures/);

  const signalled = classifyByteStabilityRun({
    status: null,
    signal: 'SIGKILL',
    stdout: '',
    stderr: '',
    hashes: {},
  });
  assert.equal(signalled.kind, 'failed');
  assert.match(signalled.detail, /was terminated by SIGKILL/);

  const abnormal = classifyByteStabilityRun({
    status: null,
    stdout: '',
    stderr: '',
    hashes: {},
  });
  assert.equal(abnormal.kind, 'failed');
  assert.match(abnormal.detail, /did not exit normally/);
});

test('two captures with identical hashes prove stability', () => {
  assert.deepEqual(
    evaluateByteStabilityRuns([capturedRun(firstHashes), capturedRun(secondHashes)]),
    { ok: true, skipped: false, failures: [] },
  );
  assert.equal(STABILITY_RUNS, 2);
});

test('a changed image fails and names the file', () => {
  const result = evaluateByteStabilityRuns([
    capturedRun(firstHashes),
    capturedRun({ ...secondHashes, 'kb.png': HASH_C }),
  ]);

  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /kb\.png: bytes differ between runs/);
});

test('missing and extra images fail with the file name and run', () => {
  const missing = evaluateByteStabilityRuns([
    capturedRun(firstHashes),
    capturedRun({ 'board.png': HASH_A }),
  ]);
  assert.match(missing.failures.join('\n'), /kb\.png: missing from run 2/);

  const extra = evaluateByteStabilityRuns([
    capturedRun({ 'board.png': HASH_A }),
    capturedRun(firstHashes),
  ]);
  assert.match(extra.failures.join('\n'), /kb\.png: missing from run 1/);
});

test('a failed first run names run 1 and stops the proof', () => {
  const result = evaluateByteStabilityRuns([failedRun]);

  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /run 1\/2 exited 1/);
  assert.doesNotMatch(result.failures.join('\n'), /only 1\/2 runs completed/);
});

test('a failed second run names run 2', () => {
  const result = evaluateByteStabilityRuns([capturedRun(), failedRun]);

  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /run 2\/2 exited 1/);
  assert.doesNotMatch(result.failures.join('\n'), /run 1\/2/);
});

test('a zero exit without any captures is not a pass', () => {
  const result = evaluateByteStabilityRuns([unprovenRun]);

  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /run 1\/2 exited 0 without writing any captures/);
});

test('an incomplete run list fails even when every completed run captured', () => {
  const result = evaluateByteStabilityRuns([capturedRun()]);

  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /only 1\/2 runs completed/);
});

test('no runs and too many runs fail', () => {
  assert.match(
    evaluateByteStabilityRuns([]).failures.join('\n'),
    /no capture runs completed/,
  );
  assert.match(
    evaluateByteStabilityRuns([
      capturedRun(),
      capturedRun(),
      capturedRun(),
    ]).failures.join('\n'),
    /expected at most 2 runs, received 3/,
  );
});

test('skips need the explicit opt-out and never masquerade as a pass', () => {
  const skipped = evaluateByteStabilityRuns([skippedRun, skippedRun], {
    allowMissing: true,
  });
  assert.deepEqual(skipped, { ok: true, skipped: true, failures: [] });

  const withoutOptOut = evaluateByteStabilityRuns([skippedRun, skippedRun]);
  assert.equal(withoutOptOut.ok, false);
  assert.match(withoutOptOut.failures.join('\n'), /puppeteer is missing/);

  const mixed = evaluateByteStabilityRuns([skippedRun, capturedRun()], {
    allowMissing: true,
  });
  assert.equal(mixed.ok, false);
  assert.match(mixed.failures.join('\n'), /mixed result cannot prove stability/);
});

test('both empty capture directories are a failure', () => {
  assert.deepEqual(compareCaptureHashes({}, {}), {
    ok: false,
    failures: ['no capture files were produced'],
  });
});

test('the report distinguishes success, skip, and failure', () => {
  assert.deepEqual(
    formatByteStabilityReport({ ok: true, skipped: false, failures: [] }),
    ['screenshot byte stability: 2/2 runs captured byte-identical images.'],
  );

  const skipped = formatByteStabilityReport({ ok: true, skipped: true, failures: [] }).join(
    '\n',
  );
  assert.match(skipped, /SKIPPED - puppeteer is not installed/);
  assert.match(skipped, /not a pass/);

  const failed = formatByteStabilityReport({
    ok: false,
    skipped: false,
    failures: ['kb.png: bytes differ between runs'],
  }).join('\n');
  assert.match(failed, /FAILED/);
  assert.match(failed, /kb\.png: bytes differ between runs/);
});

test('the skip marker stays in step with the Puppeteer policy', () => {
  const policy = readFileSync(path.join(repoRoot, 'scripts', 'e2e', 'puppeteer.mjs'), 'utf8');

  assert.ok(
    policy.includes(PUPPETEER_SKIP_PREFIX),
    'puppeteer.mjs must keep the skip line the driver recognizes',
  );
});

test('the driver captures twice into throwaway dirs and never publishes', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts', 'screenshot-byte-stability.mjs'),
    'utf8',
  );

  assert.match(source, /spawnSync\(/);
  assert.match(source, /mkdtempSync\(/);
  assert.match(source, /buildByteStabilityCaptureArgs\(/);
  assert.match(source, /const runTemp = path\.join\(temp, `tmp-\$\{index\}`\);/);
  assert.match(source, /mkdirSync\(runTemp, \{ recursive: true \}\);/);
  assert.match(
    source,
    /env: buildByteStabilityCaptureEnv\(\{ hostEnv: process\.env, runTemp \}\)/,
    'each capture must receive its own TMPDIR',
  );
  assert.match(source, /hashCaptureDir\(/);
  assert.match(source, /cwd:\s*root/);
  assert.match(source, /STABILITY_RUNS/);
  assert.doesNotMatch(source, /CHECK_UNCHANGED|check-unchanged/);
  assert.doesNotMatch(source, /acceptEnvironmentChange|accept-environment-change/);
  assert.doesNotMatch(source, /commitScreenshots\(|writeFileSync\(/);
});

test('the capture only compares against the baseline outside --output-dir mode', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts', 'screenshots.mjs'), 'utf8');

  assert.match(source, /resolveCaptureOutputDir\(/);
  assert.match(source, /captureOutputDir \? null : compareScreenshotHashes\(\{ targets \}\)/);
  assert.match(source, /verification capture wrote nothing to docs\/screenshots/);
});
