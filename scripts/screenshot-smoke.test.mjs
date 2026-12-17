// Source guard for the clean-host screenshot smoke. It proves the workflow is
// opt-in, uses a pinned browser install, and runs the real capture through the
// shell postconditions without requiring Chrome, Puppeteer, or a built tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testTmpDir } from './test-tmp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const workflowPath = path.join(repoRoot, 'deploy/screenshot-smoke-workflow.yml');
const publishedPath = path.join(repoRoot, '.github/workflows/screenshot-smoke.yml');
const smokePath = path.join(repoRoot, 'scripts/screenshot-smoke.sh');
const capturePath = path.join(repoRoot, 'scripts/screenshots.mjs');

function read(file) {
  return readFileSync(path.isAbsolute(file) ? file : path.join(repoRoot, file), 'utf8');
}

function jobBlock(name) {
  const workflow = read(workflowPath);
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `deploy/screenshot-smoke-workflow.yml must define the ${name} job`);
  const body = workflow.slice(start + 1);
  const next = body.search(/\n {2}[a-z0-9][a-z0-9-]*:\n/);
  return next === -1 ? body : body.slice(0, next);
}

test('screenshot smoke is scheduled, manual, or opted in by a PR label', () => {
  const workflow = read(workflowPath);

  assert.match(workflow, /^ {2}workflow_dispatch:$/m);
  assert.match(workflow, /^ {2}schedule:$/m);
  assert.match(workflow, /^ {4}- cron: '\d+ \d+ \* \* \*'$/m);
  assert.match(workflow, /^ {2}pull_request:\n {4}types: \[labeled\]$/m);
  assert.doesNotMatch(workflow, /^ {2}push:$/m, 'the smoke must not run on every push');
  assert.doesNotMatch(workflow, /pull_request_target/);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);

  const job = jobBlock('screenshot-smoke');
  assert.match(job, /^ {4}if: github\.event_name != 'pull_request' \|\| /m);
  assert.match(job, /github\.event\.label\.name == 'screenshot-smoke'/);
  assert.match(job, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(job, /^ {4}timeout-minutes: \d+$/m);
});

test('screenshot smoke installs a pinned browser and builds before the capture', () => {
  const job = jobBlock('screenshot-smoke');

  assert.match(job, /node-version: 24/);
  assert.match(job, /cache: npm/);
  assert.match(job, /make g\+\+ python3/);
  assert.match(job, /PUPPETEER_VERSION: '\d+\.\d+\.\d+'/);
  assert.match(job, /PUPPETEER_SKIP_DOWNLOAD: 'true'/);
  assert.match(
    job,
    /npm install --no-save --no-package-lock "puppeteer@\$PUPPETEER_VERSION"/,
  );
  assert.match(job, /^ {8}run: node scripts\/e2e\/install-capture-chrome\.mjs$/m);
  assert.doesNotMatch(job, /puppeteer browsers install/);
  assert.match(job, /npm run build/);
  assert.match(job, /\.\/scripts\/screenshot-smoke\.sh/);
  assert.doesNotMatch(job, /--allow-missing-puppeteer/);

  const expectedOrder = [
    'npm ci',
    'npm install --no-save --no-package-lock',
    'node scripts/e2e/install-capture-chrome.mjs',
    'npm run build',
    'node scripts/screenshot-byte-stability.mjs',
    'node scripts/screenshots.mjs --check-unchanged',
    './scripts/screenshot-smoke.sh',
  ];
  const positions = expectedOrder.map((needle) => job.indexOf(needle));
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      positions[index] > positions[index - 1],
      `${expectedOrder[index - 1]} must precede ${expectedOrder[index]}`,
    );
  }
});

test('screenshot smoke proves two-run byte stability before the publishing capture', () => {
  const job = jobBlock('screenshot-smoke');

  assert.match(job, /^ {6}- name: Two-run screenshot byte stability$/m);
  assert.match(
    job,
    /^ {8}run: node scripts\/screenshot-byte-stability\.mjs$/m,
  );
  assert.doesNotMatch(
    job,
    /screenshot-byte-stability\.mjs[^\n]*--allow-missing-puppeteer/,
    'the smoke must fail, not skip, when the pinned browser or capture is broken',
  );

  const timeout = job.match(/^ {4}timeout-minutes: (\d+)$/m);
  assert.ok(timeout, 'the smoke must set a job timeout');
  assert.ok(
    Number(timeout[1]) >= 60,
    'four captures need at least a 60-minute job timeout',
  );

  const build = job.indexOf('npm run build');
  const stability = job.indexOf('node scripts/screenshot-byte-stability.mjs');
  const capture = job.indexOf('./scripts/screenshot-smoke.sh');
  assert.ok(stability > build, 'the stability check must run after the build');
  assert.ok(
    stability < capture,
    'the stability check must run before the publishing capture rewrites the images',
  );
});

test('screenshot smoke installs the capture record browser build and no host fonts', () => {
  const job = jobBlock('screenshot-smoke');
  const record = JSON.parse(read('scripts/e2e/capture-environment.json'));
  const helper = read('scripts/e2e/install-capture-chrome.mjs');

  assert.match(
    job,
    /^ {8}run: node scripts\/e2e\/install-capture-chrome\.mjs$/m,
    'the smoke must install through the recorded-archive helper',
  );
  assert.match(helper, /loadApprovedEnvironment/);
  assert.match(helper, /record\.chromeVersion/);
  assert.match(helper, /chromeArchive\?\.sha256/);
  assert.match(helper, /expectedHash/);
  assert.deepEqual(
    record.informational.fontPackages,
    [],
    'the record must not require a host font package',
  );
  assert.doesNotMatch(
    job,
    /apt-get install[^\n]*fonts-dejavu/,
    'the smoke must not install a host font package',
  );
  assert.match(
    job,
    /apt-get (?:purge|remove)[^\n]*fonts-dejavu/,
    'the smoke must remove any DejaVu package the runner supplies',
  );
  assert.match(
    job,
    /fc-list[^\n]*grep[^\n]*DejaVu/i,
    'the smoke must fail when a DejaVu family survives the purge',
  );
  assert.match(
    job,
    /node scripts\/screenshots\.mjs --check-unchanged/,
    'the clean host must prove the committed bytes',
  );
});

test('the smoke fails on a dirty host and proves a fresh persistent terminal capture', () => {
  const smoke = read(smokePath);

  assert.match(smoke, /^set -euo pipefail$/m);
  assert.match(smoke, /systemctl --user is-active --quiet agent-process-segments-terminal\.service/);
  assert.match(smoke, /pgrep -f 'dist\/terminal\/daemon-main\\\.js'/);
  assert.match(smoke, /fc-list/);
  assert.match(smoke, /DejaVu/);
  assert.match(smoke, /node scripts\/screenshots\.mjs/);
  assert.match(smoke, /terminal screenshot: persistent daemon backend/);
  assert.match(smoke, /wrote docs\/screenshots\/terminal\.png/);
  assert.match(smoke, /docs\/screenshots\/terminal\.png -nt "\$marker"/);
  assert.doesNotMatch(smoke, /--allow-missing-puppeteer/);

  const serviceCheck = smoke.indexOf('systemctl --user is-active --quiet');
  const daemonCheck = smoke.indexOf("pgrep -f 'dist/terminal/daemon-main");
  const capture = smoke.indexOf('node scripts/screenshots.mjs');
  const persistentProof = smoke.indexOf('terminal screenshot: persistent daemon backend');
  const wroteProof = smoke.indexOf('wrote docs/screenshots/terminal.png');
  const freshCheck = smoke.indexOf('docs/screenshots/terminal.png -nt');
  assert.ok(serviceCheck >= 0 && daemonCheck > serviceCheck, 'check the unit before the daemon');
  assert.ok(capture > daemonCheck, 'run the capture after both host checks');
  assert.ok(persistentProof > capture, 'check the persistent proof after the capture');
  assert.ok(wroteProof > capture, 'check the published terminal capture after the capture');
  assert.ok(freshCheck > capture, 'check the terminal mtime after the capture');

  assert.notEqual(statSync(smokePath).mode & 0o111, 0, 'screenshot-smoke.sh must be executable');
});

let tempRoot;

before(() => {
  tempRoot = testTmpDir('aps-screenshot-smoke-');
});

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeStub(binDir, name, body) {
  const file = path.join(binDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function makeStubBin(prefix, { fcList, node }) {
  const dir = mkdtempSync(path.join(tempRoot, prefix));
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  writeStub(binDir, 'systemctl', 'exit 3');
  writeStub(binDir, 'pgrep', 'exit 1');
  writeStub(binDir, 'fc-list', fcList);
  writeStub(binDir, 'node', node);
  return { dir, binDir };
}

function runSmoke(binDir, env = {}) {
  return spawnSync('bash', [smokePath], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
  });
}

test('the smoke refuses a host DejaVu font even when fc-list output would fill the pipe', () => {
  const smoke = read(smokePath);
  assert.doesNotMatch(
    smoke,
    /fc-list[^\n|]*\|[^\n]*\bgrep\b[^\n]*(?:-[A-Za-z]*q|--quiet)/,
    'the fc-list check must not pipe into grep -q under pipefail',
  );

  const sentinel = path.join(tempRoot, 'capture-ran-dirty');
  const { binDir } = makeStubBin('dirty-', {
    fcList: [
      "printf '%s\\n' 'DejaVuSans.ttf: DejaVu Sans:style=Book'",
      "yes 'OtherFont.ttf: Other Font:style=Book' | head -n 20000",
    ].join('\n'),
    node: 'printf ran > "$SMOKE_CAPTURE_SENTINEL"\nexit 0',
  });

  const result = runSmoke(binDir, { SMOKE_CAPTURE_SENTINEL: sentinel });

  assert.notEqual(result.status, 0, 'a host DejaVu font must fail the smoke');
  assert.match(
    result.stderr,
    /screenshot smoke: DejaVu fonts are installed; remove them and rerun on a clean host/,
  );
  assert.match(result.stderr, /DejaVuSans\.ttf: DejaVu Sans:style=Book/);
  assert.equal(existsSync(sentinel), false, 'the capture must not run on a dirty host');
});

test('the smoke lets a DejaVu-free host reach the capture', () => {
  const sentinel = path.join(tempRoot, 'capture-ran-clean');
  const { binDir } = makeStubBin('clean-', {
    fcList: "printf '%s\\n' 'Inter.ttf: Inter:style=Regular'",
    node: 'printf ran > "$SMOKE_CAPTURE_SENTINEL"\nexit 1',
  });

  const result = runSmoke(binDir, { SMOKE_CAPTURE_SENTINEL: sentinel });

  assert.equal(existsSync(sentinel), true, 'a font-free host must reach the capture');
  assert.doesNotMatch(
    result.stderr,
    /DejaVu fonts are installed/,
    'a host without DejaVu must not trigger the font refusal',
  );
  assert.doesNotMatch(result.stderr, /fc-list is unavailable/);
});

test('the published screenshot workflow matches the deploy template when present', (t) => {
  const template = read(workflowPath);
  assert.match(template, /Publish this file byte-for-byte/);

  if (!existsSync(publishedPath)) {
    t.skip('the published workflow is not present yet');
    return;
  }
  assert.equal(readFileSync(publishedPath, 'utf8'), template);
});

test('the capture logs the persistent proof before the terminal screenshot', () => {
  const source = read(capturePath);
  const status = source.indexOf('terminal-persistence');
  const proof = source.indexOf("log: 'terminal screenshot: persistent daemon backend'");
  const proofWrite = source.indexOf('if (route.log) console.log(route.log);');
  const terminalShot = source.indexOf('captureStableShot(page, staged[route.name])');

  assert.ok(status >= 0, 'the capture must assert the persistent status line');
  assert.ok(proof > status, 'the proof must follow the persistent status');
  assert.ok(proofWrite > proof, 'the route log must be emitted by the capture loop');
  assert.ok(terminalShot > proofWrite, 'the proof must precede the terminal screenshot');
});
