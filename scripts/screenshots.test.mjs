// End-to-end guard for scripts/screenshots.mjs: a skipped capture must never
// look like a refresh of the committed images. The policy itself is unit-tested
// in scripts/e2e/puppeteer.test.mjs; this file spawns the real script with a
// module-resolution hook, so the top-level wiring, exit code, output stream, and
// untouched PNGs are proven without Puppeteer, Chrome, or a built app. Source
// checks also prove every data-testid hook and Help slug the capture uses exists
// in production code, and that it never clicks or scans visible body copy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repoRoot, 'scripts', 'screenshots.mjs');
const images = [
  'docs/screenshots/board.png',
  'docs/screenshots/master.png',
  'docs/screenshots/request.png',
  'docs/screenshots/usage.png',
  'docs/screenshots/scorecards.png',
  'docs/screenshots/kb.png',
  'docs/screenshots/skills.png',
  'docs/screenshots/config.png',
  'docs/screenshots/cell-wizard.png',
  'docs/screenshots/terminal.png',
  'docs/screenshots/help-getting-started.png',
].map((label) => ({ label, file: path.join(repoRoot, label) }));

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

function runScreenshots(t, hook, args = []) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshots-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  writeFileSync(path.join(temp, 'hooks.mjs'), hook);
  writeFileSync(
    path.join(temp, 'register.mjs'),
    "import { register } from 'node:module';\n" +
      "register(new URL('./hooks.mjs', import.meta.url));\n",
  );
  const register = pathToFileURL(path.join(temp, 'register.mjs')).href;
  const result = spawnSync(process.execPath, ['--import', register, script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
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

test('an unknown argument fails before Puppeteer is loaded', (t) => {
  const before = snapshotImages();
  const result = runScreenshots(t, MISSING_MODULE_HOOK, ['--allow-missing-pupeteer']);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /unknown argument "--allow-missing-pupeteer"/);
  assert.match(result.stderr, /usage: node scripts\/screenshots\.mjs/);
  assert.deepEqual(snapshotImages(), before);
});

function productionWebSource() {
  const webRoot = path.join(repoRoot, 'src', 'web', 'src');
  const files = readdirSync(webRoot, { recursive: true }).filter(
    (file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'),
  );
  return files.map((file) => readFileSync(path.join(webRoot, file), 'utf8')).join('\n');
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

test('screenshots capture finds staged cards by request id, not title copy', () => {
  const source = readFileSync(script, 'utf8');

  assert.match(source, /data-request-id/);
  assert.match(source, /request-card/);
  assert.doesNotMatch(source, /board card \$\{title\}/);
  assert.doesNotMatch(source, /for \(const title of \[/);
});

test('screenshots capture does not click or scan visible body copy', () => {
  const source = readFileSync(script, 'utf8');

  assert.doesNotMatch(source, /\b(?:hasText|clickText)\s*\(/);
  assert.doesNotMatch(source, /document\.body/);
  assert.doesNotMatch(source, /Rendering diagram/);
  assert.doesNotMatch(source, /HELP_FENCE_MARKERS/);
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
  assert.doesNotMatch(
    source,
    /env: buildPinnedEnv\(process\.env, pins\)/,
    'child spawns must reuse the validated env instead of rebuilding it',
  );

  const waitForTerminal = source.indexOf('await waitForTerminal(base, authCookie)');
  const stageTerminal = source.indexOf('await stageTerminal(base, port, authCookie)');
  const launch = source.indexOf('browser = await puppeteer.launch');
  assert.ok(waitForTerminal >= 0, 'the capture must await the daemon backend');
  assert.ok(stageTerminal >= 0, 'the capture must stage the terminal');
  assert.ok(launch >= 0, 'the capture must launch the browser');
  assert.ok(waitForTerminal < stageTerminal, 'terminal readiness must precede staging');
  assert.ok(stageTerminal < launch, 'terminal staging must precede the browser capture');
});
