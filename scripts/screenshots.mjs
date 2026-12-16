#!/usr/bin/env node
// Regenerate the README/Help screenshots from a staged demo board.
//
// The images are committed, so this is a maintainer tool rather than a test. It
// needs current builds of both the SPA and the server, plus Puppeteer, which is
// deliberately not a project dependency:
//   npm run build
//   npm install --no-save puppeteer
//   node scripts/e2e/install-capture-chrome.mjs          # installs the recorded build, hash-checked
//   node scripts/e2e/install-capture-chrome.mjs --verify # proves the archive on a warm cache
//   node scripts/screenshots.mjs [--allow-missing-puppeteer] [--check-unchanged]
//                                [--output-dir=<absolute path outside the repo>]
//                                [--accept-environment-change
//                                 --chrome-archive-revision=<digits>
//                                 --chrome-archive-sha256=<64 lowercase hex>]
//
// A missing Puppeteer fails the run: a skipped capture is not a refresh of the
// committed images. --allow-missing-puppeteer is the deliberate opt-out and
// prints the current image timestamps instead. A missing, corrupt, or out-of-date
// build also fails before anything is captured; rerun `npm run build` after changing code.
//
// The browser, archive, and font set are pinned by scripts/e2e/capture-environment.json.
// The capture resolves that exact Chrome for Testing build from the Puppeteer
// cache (or APS_SCREENSHOT_CHROME_PATH), visits every captured route and probes
// all visible text owners, prints the browser build, OS/arch, viewport scale,
// locale/timezone, the font family union, flags, and host details before the
// first shot, and compares them with the record. A different Chrome build, OS
// family/arch, viewport, locale/timezone, font family, or flag set
// refuses the run before anything is captured and names every differing field,
// including the pinned archive URL and checksum. --accept-environment-change is
// the deliberate opt-in: it captures and republishes every image and then
// rewrites the record, in that order. A changed Chrome build, platform, or
// architecture must also pass --chrome-archive-revision and
// --chrome-archive-sha256 so the record never inherits a stale checksum.
//
// Every run then reports whether each staged PNG is unchanged, changed, or new
// against the committed file. --check-unchanged writes nothing and exits
// non-zero on any difference, which is how a maintainer proves a host reproduces
// the committed rendering baseline. --output-dir is the verification-only
// sibling: the same capture and size validation publish into a throwaway
// directory instead of docs/screenshots/, so a caller can compare two
// independent runs byte-for-byte without touching the committed set. It cannot
// be combined with --check-unchanged or --accept-environment-change.
//
// Captures go to a throwaway .staging-* directory under the destination
// directory (docs/screenshots normally, --output-dir in verification mode). The
// committed PNGs are replaced only after every image is captured and its size
// is validated; a failure before or during that publish leaves the old set intact.
// A hard kill skips cleanup, so before capturing the script removes stale
// .staging-* directories older than an hour. The age gate keeps a live run's
// artifacts out of the sweep.
//
// Every capture on a host shares the pinned visible fixture root, so the script
// takes an exclusive lock beside it (scripts/e2e/screenshot-lock.mjs). A second
// run exits before removing or staging anything and names the holder; a lock
// left by a killed run is recovered after a bounded age. Before it sweeps
// stale staging dirs, creates the hidden temp tree, or takes that lock, the
// capture checks the root's filesystem has 256 MiB free, and refuses with the
// pinned path, the requirement, and what is available; TMPDIR cannot relocate
// the root. It also checks the hidden temp tree's filesystem — chosen by
// os.tmpdir()/TMPDIR and holding the browser profile pinned inside the tree —
// with the same 256 MiB floor when that is a different filesystem, refusing
// read-only and failing closed when free space cannot be verified.
//
// Everything runs against a throwaway database, data dir, and config. The
// script starts its own brain and terminal daemon on that temp socket, so no
// pre-running app or terminal service is needed; both children and the capture
// browser get a pinned env from scripts/e2e/env.mjs, so host app settings,
// credentials, and locale cannot change the staged images. The visible Skills
// and Terminal fixture root comes from scripts/e2e/screenshot-fixtures.mjs and
// is independent of TMPDIR: only the hidden throwaway database/data/config tree
// may follow the host temp dir. That pinned root lives on /tmp, so the capture
// host needs free space there even when TMPDIR points at another disk. It is
// removed on every exit, and the removal before each run repairs a hard kill.
// Before every shot
// the capture blurs the active element, clears the selection, and disables
// carets, animations, and transitions, so interactive paint state cannot leak
// into the committed PNGs. No agent turn starts: the master timer is longer
// than this script's deadline, and a current scorecard keeps the summary
// scheduler from catching up.
//
// Locate the staged UI through data-testid hooks and Help data-slugs, never
// through app-owned copy. The board wait enumerates the six lane ids exactly
// (scripts/e2e/board-columns.mjs), so drag handles or future column-* hooks
// cannot inflate the count. The only text this script matches is seeded fixture
// data (ids and the staged chat line), the brand identity, and the terminal
// backend status line that proves the capture is daemon-backed.
// scripts/screenshots.test.mjs fails when a hook or slug disappears or
// body-copy matching returns.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { BOARD_COLUMN_LANES, BOARD_COLUMN_SELECTOR } from './e2e/board-columns.mjs';
import { checkBuildFreshness } from './e2e/build-freshness.mjs';
import {
  CAPTURE_BROWSER_ARGS,
  CAPTURE_ENVIRONMENT_FILE_LABEL,
  chromeInstallCommand,
  compareCaptureFingerprints,
  createCaptureFingerprint,
  describeEnvironmentMismatches,
  formatCaptureEnvironment,
  mergePlatformFonts,
  resolveChromeArchivePin,
} from './e2e/capture-environment.mjs';
import {
  CHROME_PATH_ENV,
  DEFAULT_ENVIRONMENT_FILE,
  describeApprovedEnvironmentFailure,
  describeChromeResolutionFailure,
  loadApprovedEnvironment,
  readHostExtras,
  resolveCaptureChrome,
  writeApprovedEnvironment,
} from './e2e/capture-chrome.mjs';
import {
  assertScreenshotTerminalPins,
  buildPinnedEnv,
  buildScreenshotPins,
  SCREENSHOT_BROWSER_PINS,
} from './e2e/env.mjs';
import { fixtureId } from './e2e/fixture-id.mjs';
import { freePort } from './e2e/free-port.mjs';
import { installPinnedDate, PINNED_NOW } from './e2e/pinned-clock.mjs';
import { parseScreenshotArgs, resolvePuppeteer } from './e2e/puppeteer.mjs';
import {
  describeCaptureTempSpace,
  describeFixtureRootSpace,
  isSameFilesystem,
  readCaptureTempSpace,
  readFixtureRootSpace,
  SCREENSHOT_FIXTURE_LOCK,
  SCREENSHOT_FIXTURE_PATHS,
} from './e2e/screenshot-fixtures.mjs';
import {
  acquireScreenshotLock,
  formatLockHeldLines,
  releaseScreenshotLock,
} from './e2e/screenshot-lock.mjs';
import {
  assertPngSize,
  commitScreenshots,
  compareScreenshotHashes,
  createScreenshotStage,
  describeScreenshotHashReport,
  removeScreenshotStage,
  resolveCaptureOutputDir,
  screenshotHashProblems,
} from './e2e/screenshot-output.mjs';
import { waitForCaptureFonts } from './e2e/screenshot-fonts.mjs';
import { sweepStaleScreenshotSiblings } from './e2e/screenshot-siblings.mjs';
import { captureStableShot } from './e2e/screenshot-stability.mjs';
import { createSignalCleanup } from './e2e/signal-cleanup.mjs';
import { waitFor } from './e2e/wait-for.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pinnedClockPreload = new URL('./e2e/pinned-clock-preload.mjs', import.meta.url).href;
const appPath = path.join(root, 'src', 'server', 'dist', 'app.js');
const daemonPath = path.join(root, 'src', 'server', 'dist', 'terminal', 'daemon-main.js');
const approvedShotsDir = path.join(root, 'docs', 'screenshots');

// --output-dir is a verification-only capture into a throwaway directory. It
// must stay outside the checkout so a check can never rewrite the committed
// images; the normal path keeps publishing to docs/screenshots.
const parsedArgs = parseScreenshotArgs(process.argv.slice(2));
let captureOutputDir = null;
if (parsedArgs.ok && parsedArgs.outputDir) {
  try {
    captureOutputDir = resolveCaptureOutputDir({
      root,
      outputDir: parsedArgs.outputDir,
    });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
const shotsDir = captureOutputDir ?? approvedShotsDir;
// Host paths are visible in the Skills and Terminal screenshots. The fixture
// module pins that root outside the checkout and independent of TMPDIR, so only
// the hidden temp tree below may follow the host temp dir.
const { demoRoot, pluginsDir, terminalCwd } = SCREENSHOT_FIXTURE_PATHS;
// The hidden throwaway tree and the browser profile pinned inside it follow the
// host temp dir. Preflight this same value before mkdtempSync creates the tree.
const tempRoot = os.tmpdir();
const shots = Object.freeze({
  board: path.join(shotsDir, 'board.png'),
  master: path.join(shotsDir, 'master.png'),
  request: path.join(shotsDir, 'request.png'),
  usage: path.join(shotsDir, 'usage.png'),
  scorecards: path.join(shotsDir, 'scorecards.png'),
  kb: path.join(shotsDir, 'kb.png'),
  skills: path.join(shotsDir, 'skills.png'),
  config: path.join(shotsDir, 'config.png'),
  wizard: path.join(shotsDir, 'cell-wizard.png'),
  terminal: path.join(shotsDir, 'terminal.png'),
  help: path.join(shotsDir, 'help-getting-started.png'),
});
// The capture targets. `file` is the committed path normally and the
// verification output path under --output-dir; labels stay stable so reports
// and skip diagnostics still name the committed capture.
const COMMITTED_SHOTS = Object.freeze(
  Object.entries(shots).map(([name, file]) => ({
    label: `docs/screenshots/${path.basename(file)}`,
    file,
    name,
  })),
);
const DESKTOP_SHOT_SIZE = Object.freeze({ width: 2880, height: 1900 });
const DEADLINE_MS = 5 * 60_000;
const MASTER_INTERVAL_MINUTES = 15;
const HELP_VIEWPORT_WIDTH = 1440;
const HELP_MAX_HEIGHT = 3200;
const HELP_BOTTOM_MARGIN = 12;
const HELP_DIALOG = '[data-testid="help-dialog"]';
const HELP_ARTICLE = '[data-testid="help-article"]';
const HELP_MERMAID = 'svg[id^="help-mermaid-"]';
const HELP_SLUG = 'getting-started';
const BRAND_TITLE = 'Agent Process Segments';
const OLD_BRAND_TAGLINE = 'process segments for agents';
const SEED_CHAT_MESSAGE = 'Give me a quick status for this cell.';
const SEED_REQUEST_MESSAGE = 'Which files does the search ranking change touch?';
const TERMINAL_MARKER = 'wrote docs/screenshots/terminal.png';
// The staged PTY is attached at this size, so the fitted xterm must still offer
// at least this many columns or the fixed transcript would wrap.
const SCREENSHOT_TERMINAL_COLS = 120;
const SCREENSHOT_TERMINAL_ROWS = 30;
// The one app-owned line this capture asserts on purpose: it proves the panel
// is showing the daemon backend rather than the in-process escape hatch.
const TERMINAL_PERSISTENT_TEXT = 'Persistent — shells survive a brain restart';
const PLUGIN_SEEDS = Object.freeze([
  {
    slug: 'release-checklist',
    description: 'Checks changelog and release notes before a merge is marked ready.',
  },
  {
    slug: 'testing-helper',
    description: 'Suggests the smallest test run for the files a request changes.',
  },
]);

// The approved environment record names the exact browser this tool pins. It is
// read before the Puppeteer guard so a first-run install hint names the pinned
// build instead of "latest".
const approvedEnvironment = loadApprovedEnvironment();
const approvedRecord = approvedEnvironment.ok ? approvedEnvironment.record : null;

// The guard runs before the build check so --allow-missing-puppeteer also works
// on an unbuilt tree; a deliberate skip wins over "run npm run build first".
const guard = await resolvePuppeteer({
  // Hand over the one argv parse: the guard decides from the same result the
  // capture used for --output-dir, so the two can never disagree.
  parsed: parsedArgs,
  // Skip diagnostics name the real committed files even under --output-dir,
  // where the capture targets live in a throwaway directory.
  outputs: COMMITTED_SHOTS.map(({ label, name }) => ({
    label,
    file: path.join(approvedShotsDir, path.basename(shots[name])),
  })),
  installHint: chromeInstallCommand(approvedRecord?.chromeVersion),
});
if (!guard.ok) {
  for (const line of guard.lines) console.error(line);
  process.exit(guard.exitCode);
}
const puppeteer = guard.puppeteer;

// A missing record may be bootstrapped by --accept-environment-change; an
// unreadable or invalid one is always a restore, never an overwrite.
if (!approvedEnvironment.ok) {
  const bootstrapable =
    guard.acceptEnvironmentChange && approvedEnvironment.reason === 'missing';
  if (!bootstrapable) {
    for (const line of describeApprovedEnvironmentFailure(approvedEnvironment)) {
      console.error(line);
    }
    process.exit(1);
  }
}

const chromeResolution = await resolveCaptureChrome({
  version: approvedRecord?.chromeVersion,
  explicitPath: process.env[CHROME_PATH_ENV],
});
let executablePath = chromeResolution.ok ? chromeResolution.executablePath : undefined;
if (!chromeResolution.ok) {
  const bootstrapable =
    guard.acceptEnvironmentChange && chromeResolution.reason === 'no-pinned-version';
  if (!bootstrapable) {
    for (const line of describeChromeResolutionFailure(chromeResolution, {
      record: approvedRecord,
    })) {
      console.error(line);
    }
    process.exit(1);
  }
  // Bootstrap only: there is no record to name a build, so adopt the browser
  // Puppeteer itself resolves and let --accept-environment-change write it.
  try {
    executablePath = puppeteer.executablePath();
  } catch (error) {
    console.error('screenshots: cannot bootstrap the environment record without a browser');
    console.error(`  ${error.message}`);
    for (const line of describeChromeResolutionFailure(chromeResolution, {
      record: approvedRecord,
    })) {
      console.error(line);
    }
    process.exit(1);
  }
}

const freshness = checkBuildFreshness({ root });
const problems = freshness.ok ? [] : freshness.problems;
// checkBuildFreshness covers app.js and the SPA; the capture also needs the
// separately built terminal daemon.
if (!existsSync(daemonPath)) {
  problems.push('server: src/server/dist/terminal/daemon-main.js is missing');
}
if (problems.length > 0) {
  console.error('screenshots: the built app is missing or stale; run `npm run build` first:');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

// The pinned root and the hidden capture temp tree (with the browser profile
// pinned inside it) live on host temp filesystems, so refuse before the
// stale-staging sweep, the hidden temp tree, the shared-root lock, or any seed
// when either filesystem cannot hold the capture. Both checks are read-only, so
// a refusal cannot delete a pre-existing root or any other artifact. When both
// targets are on the same filesystem (default TMPDIR=/tmp), report it once.
const fixtureSpace = readFixtureRootSpace(demoRoot);
const tempSpace = readCaptureTempSpace(tempRoot);
const sameCaptureFilesystem = isSameFilesystem({
  first: fixtureSpace,
  second: tempSpace,
  deviceOf: (probe) => statSync(probe).dev,
});
const spaceProblems = [
  ...describeFixtureRootSpace({ root: demoRoot, space: fixtureSpace }),
  ...(sameCaptureFilesystem
    ? []
    : describeCaptureTempSpace({ root: tempRoot, space: tempSpace })),
];
if (spaceProblems.length > 0) {
  for (const line of spaceProblems) console.error(line);
  process.exit(1);
}

const staleSiblings = sweepStaleScreenshotSiblings({
  destinations: COMMITTED_SHOTS.map(({ file }) => file),
  log: (message) => console.error(`screenshots: ${message}`),
});
if (staleSiblings.removed.length > 0) {
  console.error(
    `screenshots: removed ${staleSiblings.removed.length} stale screenshot artifact(s)`,
  );
}

// The built modules own the schema and process defaults, so the seed cannot
// drift from the server.
const { openDb } = await import(path.join(root, 'src', 'server', 'dist', 'db.js'));
const { defaultProcess } = await import(
  path.join(root, 'src', 'server', 'dist', 'process', 'defaults.js')
);
const { DEFAULT_MASTER_PROMPT, DEFAULT_SUMMARY_PROMPT } = await import(
  path.join(root, 'src', 'server', 'dist', 'settings.js')
);
const Database = (await import('better-sqlite3')).default;

const temp = mkdtempSync(path.join(tempRoot, 'aps-screenshots-'));
const browserProfileDir = path.join(temp, 'browser-profile');
const dbPath = path.join(temp, 'screenshots.sqlite');
const dataDir = path.join(temp, 'data');
const configPath = path.join(temp, 'config.json');
const processPath = path.join(temp, 'process.json');
const errorLog = path.join(temp, 'errors.log');
const xdgConfig = path.join(temp, 'xdg-config');
const xdgState = path.join(temp, 'xdg-state');

// One fixture instant drives the seed, the spawned server, and the capture
// browser. Moving it is a deliberate recapture (see e2e/pinned-clock.mjs).
const now = PINNED_NOW;
const day = 24 * 60 * 60_000;
const masterConfig = {
  enabled: true,
  intervalMinutes: MASTER_INTERVAL_MINUTES,
  idleMinutes: 10,
  autoReview: true,
  prompt: DEFAULT_MASTER_PROMPT,
};

let server = null;
let daemon = null;
let browser = null;
let stage = null;
let fixtureLock = null;
let helpCaptureHeight = 0;
const serverLogs = [];
const daemonLogs = [];
const CLEANUP_TIMEOUT_MS = 3000;
let cleanupFailed = false;

async function closeBrowser() {
  const current = browser;
  if (!current) return;

  let timer;
  try {
    const needsKill = await Promise.race([
      Promise.resolve()
        .then(() => current.close())
        .then(
          () => false,
          () => true,
        ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), CLEANUP_TIMEOUT_MS);
      }),
    ]);

    if (needsKill) {
      try {
        current.process()?.kill('SIGKILL');
      } catch {
        // The browser already exited; nothing left to release.
      }
    }
  } finally {
    clearTimeout(timer);
    if (browser === current) browser = null;
  }
}

/** Stop a child with the shared SIGTERM → SIGKILL grace window. */
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  let timer;
  try {
    await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // The child exited between SIGTERM and the timeout.
          }
          resolve();
        }, CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopServer() {
  const current = server;
  if (!current) return;
  try {
    await stopChild(current);
  } finally {
    if (server === current) server = null;
  }
}

async function stopDaemon() {
  const current = daemon;
  if (!current) return;
  try {
    await stopChild(current);
  } finally {
    if (daemon === current) daemon = null;
  }
}

function removeTree(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function removeTemp() {
  removeTree(temp);
}

// The pinned visible fixture root is shared and not mkdtemp output, so it needs
// its own step instead of riding along with the hidden temp tree. Only the run
// that holds the capture lock may remove it: a refused run found the root
// already owned by another capture and must leave that capture's fixtures alone.
function removeDemoRoot() {
  if (!fixtureLock) return;
  removeTree(demoRoot);
}

function removeStage() {
  const current = stage;
  if (!current) return;
  try {
    removeScreenshotStage(current.dir);
  } finally {
    if (stage === current) stage = null;
  }
}

// Every capture on a host shares the pinned fixture root, so the lock is
// released only after the browser, server, daemon, demo root, and staging are
// gone: they can still read plugins/ and repo/ during teardown.
// releaseScreenshotLock never throws and only unlinks a lock this run owns.
function releaseFixtureLock() {
  const current = fixtureLock;
  fixtureLock = null;
  if (current) releaseScreenshotLock(current);
}

async function cleanup() {
  const steps = [
    ['browser', closeBrowser],
    ['server', stopServer],
    ['terminal daemon', stopDaemon],
    ['demo root', removeDemoRoot],
    ['temp dir', removeTemp],
    ['staging dir', removeStage],
    ['fixture lock', releaseFixtureLock],
  ];
  for (const [label, step] of steps) {
    try {
      await step();
    } catch (error) {
      cleanupFailed = true;
      console.error(
        `screenshots: ${label} cleanup failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}

// A second signal cannot await cleanup, so release every handle synchronously
// and let the coordinator exit immediately.
function forceCleanup() {
  if (browser) {
    try {
      browser.process()?.kill('SIGKILL');
    } catch {
      // The browser already exited.
    }
    browser = null;
  }
  if (server) {
    try {
      server.kill('SIGKILL');
    } catch {
      // The server already exited.
    }
    server = null;
  }
  if (daemon) {
    try {
      daemon.kill('SIGKILL');
    } catch {
      // The daemon already exited.
    }
    daemon = null;
  }
  try {
    removeDemoRoot();
  } catch {
    // Best effort on the forced path; the coordinator exits anyway.
  }
  try {
    removeTree(temp);
  } catch {
    // Best effort on the forced path; the coordinator exits anyway.
  }
  try {
    removeStage();
  } catch {
    stage = null;
    // Best effort on the forced path; the coordinator exits anyway.
  }
  try {
    releaseFixtureLock();
  } catch {
    fixtureLock = null;
    // Best effort on the forced path; the coordinator exits anyway.
  }
}

// Installed before capture() can spawn the brain or browser, so Ctrl-C during
// startup still routes through the one cleanup path.
const signalCleanup = createSignalCleanup({ cleanup, force: forceCleanup });

function settle(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seed() {
  const db = openDb(dbPath);
  try {
    const cellProcess = defaultProcess(masterConfig);
    // The demo drawer shows every segment enabled, like an operator who has
    // turned on the full pipeline for this cell.
    cellProcess.segments = cellProcess.segments.map((segment) => ({ ...segment, enabled: true }));

    const personalId = fixtureId('cell:personal');
    const workId = fixtureId('cell:work');
    const insertCell = db.prepare(
      `INSERT INTO cells
         (id, name, master_enabled, master_interval_minutes, max_concurrent, harness, model,
          effort, process_json, created_at)
       VALUES (?, ?, 1, NULL, 3, NULL, NULL, NULL, ?, ?)`,
    );
    insertCell.run(personalId, 'Personal', null, now - 30 * day);
    insertCell.run(workId, 'Work repo', JSON.stringify(cellProcess), now - 30 * day);

    const insertRequest = db.prepare(
      `INSERT INTO requests
         (id, title, body, state, groomed, clarify_started, agent_status, unchecked, cell_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Column mapping: Requests is clarify+not started; Plan is clarify+started.
    const demo = [
      ['Add ranking load test', 'clarify', 0, 'none', 0, 0],
      ['Add export endpoint', 'clarify', 0, 'idle', 0, 14 * 60_000],
      ['Weekend photo workflow', 'clarify', 0, 'idle', 0, 20 * 60_000],
      ['Refactor auth middleware', 'clarify', 1, 'idle', 0, 28 * 60_000],
      ['Mobile nav polish', 'clarify', 1, 'idle', 0, 45 * 60_000],
      ['Billing webhook retries', 'dispatch', 1, 'working', 0, 3 * 60_000],
      ['Home lab notes', 'dispatch', 1, 'idle', 0, 50 * 60_000],
      ['Search ranking', 'review', 1, 'idle', 1, 0],
      ['API pagination', 'review', 1, 'idle', 1, 60 * 60_000],
      ['Worktree cleanup', 'review', 1, 'idle', 0, 2 * 60 * 60_000],
      ['Merge billing retries', 'merge', 1, 'idle', 0, 6 * 60_000],
      ['Digest: queue semantics', 'finalize', 1, 'idle', 0, 3 * 60 * 60_000],
    ];
    const ids = new Map();
    for (const [title, state, started, status, unchecked, ageMs] of demo) {
      const id = fixtureId(`request:${title}`);
      ids.set(title, id);
      const updatedAt = now - ageMs;
      insertRequest.run(
        id,
        title,
        `Staged demo request for the ${state} segment.`,
        state,
        started,
        started,
        status,
        unchecked,
        workId,
        updatedAt - 2 * 60 * 60_000,
        updatedAt,
      );
    }

    const insertEvent = db.prepare(
      `INSERT INTO master_events (id, cell_id, request_id, action, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const events = [
      [
        'cycle',
        null,
        0,
        JSON.stringify({
          dispatch: 4,
          started: 1,
          prodded: 1,
          advanced: 1,
          followUps: 1,
          skipped: 1,
        }),
      ],
      ['prod', 'Search ranking', 20_000, 'Search ranking in Review'],
      ['review', 'Search ranking', 14_000, 'Search ranking ready for review'],
      ['advance', 'Merge billing retries', 9_000, 'Merge billing retries → Finalize'],
      ['followup', 'Add ranking load test', 5_000, 'Add ranking load test'],
      ['skip', 'Billing webhook retries', 2_000, 'Billing webhook retries still working'],
    ];
    for (const [index, [action, title, ageMs, detail]] of events.entries()) {
      insertEvent.run(
        fixtureId(`event:${index}:${action}`),
        workId,
        title ? (ids.get(title) ?? null) : null,
        action,
        detail,
        now - ageMs,
      );
    }

    const detailRequestId = ids.get('Search ranking');
    assert(detailRequestId, 'staged request drawer request is missing');
    db.prepare(
      `UPDATE requests
          SET body = ?, acceptance_criteria = ?, context = ?, target_repo = ?,
              branch = ?, cr_url = ?
        WHERE id = ?`,
    ).run(
      'Search ranking currently re-ranks every result on each keystroke. Cache the ' +
        'candidate set and add a regression test for the empty-query path.',
      '- [ ] Ranking stays stable for an unchanged query\n' +
        '- [ ] The empty-query path returns the default order\n' +
        '- [ ] The request drawer still shows the review handoff',
      'The index is rebuilt by the nightly job. Keep the change inside the search ' +
        'package and do not touch the auth middleware.',
      'https://github.com/example/search-service',
      'feat/search-ranking-cache',
      'https://github.com/example/search-service/pull/42',
      detailRequestId,
    );

    const insertKb = db.prepare(
      `INSERT INTO kb_entries (id, request_id, title, content, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const kbSeed = [
      [
        'Search ranking handoff',
        'The search package owns the candidate cache. Empty queries must keep the ' +
          'default order, and the nightly index rebuild is the only writer outside ' +
          'requests.',
        'API pagination',
        4 * 60 * 60_000,
      ],
      [
        'Billing webhook retry rules',
        'Retries use exponential backoff capped at fifteen minutes. Duplicate events ' +
          'are keyed by provider event id, so a replay never double-charges a request.',
        'Billing webhook retries',
        2 * day,
      ],
      [
        'Worktree cleanup policy',
        'A request worktree is removed after merge unless its branch has unmerged ' +
          'commits. The final transcript and digest remain in the data directory.',
        'Worktree cleanup',
        5 * day,
      ],
    ];
    for (const [title, content, requestTitle, ageMs] of kbSeed) {
      insertKb.run(fixtureId(`kb:${title}`), ids.get(requestTitle), title, content, now - ageMs);
    }

    const insertPrice = db.prepare(
      `INSERT INTO model_pricing
         (id, model, effective_from, input_usd_per_mtok, output_usd_per_mtok,
          cache_read_usd_per_mtok, cache_write_usd_per_mtok, reasoning_usd_per_mtok,
          source, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const prices = [
      ['claude-sonnet-4-5', 3, 15, 0.3, 3.75, 15, 'Anthropic list price'],
      ['opencode-go/deepseek-v4.1-flash', 0.3, 1.2, 0.03, 0.3, 1.2, 'Opencode catalog'],
    ];
    for (const [model, input, output, cacheRead, cacheWrite, reasoning, source] of prices) {
      insertPrice.run(
        fixtureId(`price:${model}`),
        model,
        now - 30 * day,
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        source,
        'Staged demo price',
        now - 30 * day,
      );
    }

    const insertUsage = db.prepare(
      `INSERT INTO usage_events
         (id, turn_id, session_id, scope, cell_id, request_id, model, effort,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cache_read_reported, cache_write_reported, reasoning_tokens, cost_usd,
          segment, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Reported rows keep the harness cost; null-cost rows use the staged prices
    // above, except the last model, which stays deliberately unpriced.
    const usageSeed = [
      ['Search ranking', 'claude-sonnet-4-5', 'review', 2 * 60 * 60_000, 148_000, 21_000, 320_000, 42_000, 3_100, 1.42],
      ['API pagination', 'claude-sonnet-4-5', 'implement', 6 * 60 * 60_000, 96_000, 14_000, 210_000, 24_000, 1_800, null],
      ['Billing webhook retries', 'opencode-go/deepseek-v4.1-flash', 'dispatch', 9 * 60 * 60_000, 182_000, 33_000, 540_000, 61_000, 4_200, 0.68],
      ['Merge billing retries', 'opencode-go/deepseek-v4.1-flash', 'merge', 26 * 60 * 60_000, 74_000, 9_000, 160_000, 18_000, 1_100, null],
      ['Worktree cleanup', 'claude-sonnet-4-5', 'review', 2 * day + 3 * 60 * 60_000, 121_000, 17_000, 280_000, 35_000, 2_400, 1.12],
      ['Refactor auth middleware', 'claude-sonnet-4-5', 'plan', 3 * day + 5 * 60 * 60_000, 88_000, 12_000, 190_000, 22_000, 1_500, null],
      ['Home lab notes', 'local/staged-unpriced', 'implement', 4 * day + 2 * 60 * 60_000, 42_000, 6_000, 90_000, 10_000, 700, null],
      ['Mobile nav polish', 'opencode-go/deepseek-v4.1-flash', 'finalize', 5 * day + 4 * 60 * 60_000, 133_000, 19_000, 300_000, 38_000, 2_600, 0.54],
      ['Add ranking load test', 'claude-sonnet-4-5', 'intake', 6 * day + 6 * 60 * 60_000, 67_000, 8_000, 150_000, 16_000, 900, null],
    ];
    for (const [
      title,
      model,
      segment,
      ageMs,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      cost,
    ] of usageSeed) {
      const requestId = ids.get(title) ?? null;
      const cellId = title === 'Home lab notes' ? personalId : workId;
      insertUsage.run(
        fixtureId(`usage:${title}:event`),
        fixtureId(`usage:${title}:turn`),
        fixtureId(`usage:${title}:session`),
        requestId === null ? 'master' : 'request',
        cellId,
        requestId,
        model,
        input,
        output,
        cacheRead,
        cacheWrite,
        1,
        1,
        reasoning,
        cost,
        segment,
        now - ageMs,
      );
    }

    const insertVisit = db.prepare(
      `INSERT INTO request_segment_visits
         (id, request_id, cell_id, segment, entered_at, exited_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertSegmentTurn = db.prepare(
      `INSERT INTO request_segment_turns
         (turn_id, request_id, cell_id, segment, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const segmentSeed = [
      ['Search ranking', workId, 'review', 3 * 60 * 60_000, 20 * 60_000, 45 * 60_000],
      ['API pagination', workId, 'implement', 8 * 60 * 60_000, 50 * 60_000, 110 * 60_000],
      ['Billing webhook retries', workId, 'dispatch', 12 * 60 * 60_000, 70 * 60_000, 95 * 60_000],
      ['Merge billing retries', workId, 'merge', 30 * 60 * 60_000, 25 * 60_000, 55 * 60_000],
      ['Home lab notes', personalId, 'implement', 4 * day, 15 * 60_000, 40 * 60_000],
    ];
    for (const [title, cellId, segment, ageMs, activeMs, wallMs] of segmentSeed) {
      const requestId = ids.get(title);
      const start = now - ageMs;
      insertVisit.run(fixtureId(`visit:${title}`), requestId, cellId, segment, start, start + wallMs);
      insertSegmentTurn.run(fixtureId(`segment-turn:${title}`), requestId, cellId, segment, start, start + activeMs);
    }

    // A current scorecard keeps the summary scheduler from generating one (and
    // starting a model turn) during capture.
    const stats = {
      windowStart: now - 6 * 60 * 60_000,
      windowEnd: now,
      windowMinutes: 360,
      cell: { id: workId, name: 'Work repo' },
      requests: {
        total: 12,
        byState: {
          clarify: 5,
          dispatch: 2,
          review: 3,
          merge: 1,
          finalize: 1,
          done: 0,
          dropped: 0,
        },
        created: 4,
        updated: 12,
        completed: 0,
        dropped: 0,
        stalled: [],
        unchecked: 2,
        agentStatus: { none: 1, idle: 10, working: 1, blocked: 0, error: 0 },
      },
      activity: {
        cycles: 3,
        started: 2,
        prodded: 4,
        reviewed: 3,
        advanced: 2,
        followUps: 1,
        skipped: 1,
        followUpTitles: ['Add ranking load test'],
        skipReasons: ['Billing webhook retries still working'],
      },
      previous: {
        created: 2,
        completed: 1,
        dropped: 0,
        activity: {
          cycles: 2,
          started: 1,
          prodded: 2,
          reviewed: 1,
          advanced: 1,
          followUps: 0,
          skipped: 0,
        },
      },
    };
    db.prepare(
      `INSERT INTO cell_summaries
         (id, cell_id, window_start, window_end, window_minutes, content, stats_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      fixtureId('summary:work:latest'),
      workId,
      stats.windowStart,
      stats.windowEnd,
      stats.windowMinutes,
      [
        '## Summary',
        'A steady window: work moved through Review and Merge with one follow-up.',
        '',
        '## Throughput',
        '- 4 created, 0 completed, 0 dropped',
        '- 12 requests updated in the window',
        '',
        '## Pipeline',
        '- 5 in Requests/Plan, 2 in Implement, 3 in Review',
        '- 1 in Merge, 1 in Finalize, 2 unchecked',
        '',
        '## Automation',
        '- 3 cycles · 2 started · 4 prodded · 3 reviewed',
        '- 2 advanced · 1 follow-up · 1 skipped',
        '',
        '## Risks',
        '- Billing webhook retries is still working.',
        '',
        '## Trend',
        'More activity than the previous window.',
      ].join('\n'),
      JSON.stringify(stats),
      now,
    );

    const insertSummary = db.prepare(
      `INSERT INTO cell_summaries
         (id, cell_id, window_start, window_end, window_minutes, content, stats_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const personalStats = {
      ...stats,
      cell: { id: personalId, name: 'Personal' },
      requests: {
        ...stats.requests,
        total: 0,
        byState: {
          clarify: 0,
          dispatch: 0,
          review: 0,
          merge: 0,
          finalize: 0,
          done: 0,
          dropped: 0,
        },
        created: 0,
        updated: 0,
        unchecked: 0,
        agentStatus: { none: 0, idle: 0, working: 0, blocked: 0, error: 0 },
      },
      activity: {
        cycles: 0,
        started: 0,
        prodded: 0,
        reviewed: 0,
        advanced: 0,
        followUps: 0,
        skipped: 0,
        followUpTitles: [],
        skipReasons: [],
      },
      previous: {
        created: 0,
        completed: 0,
        dropped: 0,
        activity: {
          cycles: 0,
          started: 0,
          prodded: 0,
          reviewed: 0,
          advanced: 0,
          followUps: 0,
          skipped: 0,
        },
      },
    };
    insertSummary.run(
      fixtureId('summary:personal:latest'),
      personalId,
      now - 6 * 60 * 60_000,
      now,
      360,
      [
        '## Summary',
        'A quiet window: no requests are assigned to this cell yet.',
        '',
        '## Throughput',
        '- 0 created, 0 completed, 0 dropped',
        '',
        '## Risks',
        '- Add a request to this cell to start its pipeline.',
      ].join('\n'),
      JSON.stringify(personalStats),
      now - 30 * 60_000,
    );
    // A second Work repo report becomes the "Earlier scorecards" disclosure.
    insertSummary.run(
      fixtureId('summary:work:earlier'),
      workId,
      now - 42 * 60 * 60_000,
      now - 36 * 60 * 60_000,
      360,
      [
        '## Summary',
        'An earlier window with the same steady pipeline and one follow-up.',
        '',
        '## Throughput',
        '- 2 created, 1 completed, 0 dropped',
        '',
        '## Automation',
        '- 2 cycles · 1 started · 2 prodded',
      ].join('\n'),
      JSON.stringify(stats),
      now - 36 * 60 * 60_000,
    );

    const masterDir = path.join(dataDir, 'requests', `__master__:${workId}`);
    mkdirSync(masterDir, { recursive: true });
    writeFileSync(
      path.join(masterDir, 'transcript.json'),
      JSON.stringify(
        [
          {
            role: 'you',
            kind: 'text',
            text: SEED_CHAT_MESSAGE,
            ts: now - 120_000,
          },
          {
            role: 'agent',
            kind: 'text',
            text:
              'Last cycle: 1 prodded, 1 advanced, 1 follow-up, 1 skipped. ' +
              'Search ranking is in Review after the agent reported READY FOR REVIEW. ' +
              'Merge billing retries is queued for Finalize.',
            ts: now - 110_000,
          },
        ],
        null,
        2,
      ),
    );

    const detailDir = path.join(dataDir, 'requests', detailRequestId);
    mkdirSync(detailDir, { recursive: true });
    writeFileSync(
      path.join(detailDir, 'transcript.json'),
      JSON.stringify(
        [
          {
            role: 'you',
            kind: 'text',
            text: SEED_REQUEST_MESSAGE,
            ts: now - 90_000,
          },
          {
            role: 'agent',
            kind: 'text',
            text:
              'The change is limited to src/search/ranking.ts and the candidate cache. ' +
              'I added the empty-query regression in src/search/ranking.test.ts; the ' +
              'full search package passes.',
            ts: now - 75_000,
          },
        ],
        null,
        2,
      ),
    );

    for (const plugin of PLUGIN_SEEDS) {
      const dir = path.join(pluginsDir, plugin.slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'plugin.json'),
        `${JSON.stringify({ name: plugin.slug, description: plugin.description }, null, 2)}\n`,
      );
    }

    return {
      requestIds: ids,
      detailRequestId,
      cellIds: { personal: personalId, work: workId },
    };
  } finally {
    db.close();
  }
}

function writeConfig() {
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        master: masterConfig,
        summary: {
          enabled: true,
          intervalMinutes: 6 * 60,
          windowMinutes: 6 * 60,
          prompt: DEFAULT_SUMMARY_PROMPT,
        },
      },
      null,
      2,
    )}\n`,
  );
}

/** One pin set for the brain and the terminal daemon it dials. */
function screenshotPins(port) {
  return buildScreenshotPins({
    root,
    temp,
    dbPath,
    dataDir,
    configPath,
    processPath,
    errorLogPath: errorLog,
    xdgConfig,
    xdgState,
    // Stable paths keep the visible Skills and Terminal locations identical on
    // every capture and keep the request worktree out of the image.
    pluginsDir,
    terminalCwd,
    port,
  });
}

function startServer(env) {
  // The preload freezes the server's clock at the same pin as the seed and the
  // browser, so timestamp-derived labels cannot drift between captures.
  const child = spawn(process.execPath, ['--import', pinnedClockPreload, appPath], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => serverLogs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => serverLogs.push(chunk.toString()));
  return child;
}

/**
 * Start the terminal daemon the capture's brain dials. The pinned socket lives
 * in the throwaway data dir, so the run never attaches to the host's service;
 * daemon-main replaces a stale socket only after its connect probe fails.
 */
function startDaemon(env) {
  const child = spawn(process.execPath, [daemonPath], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => daemonLogs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => daemonLogs.push(chunk.toString()));
  return child;
}

function tailLogs(lines) {
  return lines.join('').trim().split('\n').slice(-20).join('\n');
}

function daemonExitReason() {
  const current = daemon;
  if (!current) return null;
  if (current.exitCode === null && current.signalCode === null) return null;
  const status =
    current.exitCode === null
      ? `signal ${String(current.signalCode)}`
      : `code ${current.exitCode}`;
  const detail = tailLogs(daemonLogs);
  return `the terminal daemon exited (${status}) before it was ready` +
    (detail === '' ? '' : `:\n${detail}`);
}

/**
 * Wait until the brain reports a reachable, persistent terminal backend. That
 * is the daemon path; a missing daemon reports `available:false`, and the
 * in-process escape hatch reports `persistent:false`.
 */
async function waitForTerminal(base) {
  await waitFor(
    async () => {
      const response = await fetch(`${base}/api/terminal`);
      if (!response.ok) return false;
      const status = await response.json();
      return status.available === true && status.persistent === true;
    },
    { label: 'the terminal daemon', timeout: 20_000, failFast: daemonExitReason },
  );
}

function markWorking() {
  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    const row = db.prepare("SELECT id FROM requests WHERE title = 'Billing webhook retries'").get();
    assert(row, 'staged working request is missing');
    db.prepare("UPDATE requests SET agent_status = 'working' WHERE id = ?").run(row.id);
  } finally {
    db.close();
  }
}

async function openRoute(page, url, label) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await waitFor(
    () =>
      page.evaluate(
        (title) =>
          document.querySelector('[data-testid="brand-title"]')?.textContent?.trim() === title,
        BRAND_TITLE,
      ),
    { label: `the ${label} branding` },
  );
}

/**
 * Stage a live PTY with fixed output so the terminal screenshot never depends
 * on the host prompt, user, or working directory. The shell stays alive; the
 * browser attaches to the same session and replays this buffer.
 */
async function stageTerminal(base, port) {
  const response = await fetch(`${base}/api/terminals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 201, `terminal create returned ${response.status}`);
  const session = await response.json();
  assert(typeof session.id === 'string' && session.id !== '', 'terminal create returned no id');

  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws/terminal?sessionId=${encodeURIComponent(session.id)}&cols=${SCREENSHOT_TERMINAL_COLS}&rows=${SCREENSHOT_TERMINAL_ROWS}`,
    {},
  );
  // A daemon-backed attach finishes asynchronously: the brain only starts
  // forwarding browser input after its socket round-trip. Sending on `open`
  // loses the command against a detached daemon, so wait for its ready frame.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error('terminal websocket not ready')),
      15_000,
    );
    function finish(error) {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (error) reject(error);
      else resolve();
    }
    function onMessage(data) {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.t === 'ready') finish();
    }
    function onError() {
      finish(new Error('terminal websocket failed'));
    }
    function onClose() {
      finish(new Error('terminal websocket closed before ready'));
    }
    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.on('close', onClose);
  });

  // The command is echoed before `clear` runs, so the marker appears twice:
  // once in the echo and once in the fixed output. Waiting for both proves the
  // command finished instead of only reaching the shell.
  const command =
    "export PS1='$ '; stty -echo; clear; printf '\\033[32m$\\033[0m git status\\nOn branch main\\nnothing to commit, working tree clean\\n\\n\\033[32m$\\033[0m npm run check:docs\\nchecked 14 Help pages, 96 links\\n\\n\\033[32m$\\033[0m node scripts/screenshots.mjs\\nwrote docs/screenshots/board.png\\nwrote docs/screenshots/master.png\\nwrote docs/screenshots/terminal.png\\n'; stty echo\r";

  await new Promise((resolve, reject) => {
    let seen = 0;
    const timer = setTimeout(() => reject(new Error('terminal output marker not seen')), 15_000);
    socket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.t !== 'data' || typeof message.data !== 'string') return;
      if (!message.data.includes(TERMINAL_MARKER)) return;
      seen += message.data.split(TERMINAL_MARKER).length - 1;
      if (seen < 2) return;
      clearTimeout(timer);
      resolve();
    });
    socket.send(JSON.stringify({ type: 'input', data: command }));
  });

  // Let the final prompt paint before detaching; the buffer is what the panel
  // replays, and the shell remains alive for the browser attachment.
  await new Promise((resolve) => setTimeout(resolve, 300));
  socket.close();
  return session;
}

async function helpDiagramState(page) {
  return page.evaluate(
    ({ articleSelector, mermaidSelector }) => {
      const article = document.querySelector(articleSelector);
      if (!article) {
        return {
          found: false,
          slug: null,
          svgs: 0,
          loading: 0,
          errors: 0,
          text: '',
          rects: [],
        };
      }

      const svgs = [...article.querySelectorAll(mermaidSelector)];
      return {
        found: true,
        slug: article.getAttribute('data-slug'),
        svgs: svgs.length,
        loading: article.querySelectorAll('[data-testid="mermaid-loading"]').length,
        errors: article.querySelectorAll('[data-testid="mermaid-error"]').length,
        text: article.textContent?.slice(0, 300) ?? '',
        rects: svgs.map((svg) => {
          // The wrapper carries the diagram's padding; measure it so the
          // capture includes the full bordered card.
          const rect = (svg.parentElement ?? svg).getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
        }),
      };
    },
    { articleSelector: HELP_ARTICLE, mermaidSelector: HELP_MERMAID },
  );
}

function describeHelpState(state) {
  if (!state?.found) return 'the Help article is missing';
  const details = [`${state.svgs} Mermaid SVG(s)`];
  if (state.loading > 0) details.push(`${state.loading} diagram(s) still loading`);
  if (state.errors > 0) details.push(`${state.errors} diagram(s) failed to render`);
  return `${details.join('; ')}; article text: ${state.text}`;
}

function helpDiagramsReady(state) {
  return (
    state.found &&
    state.slug === HELP_SLUG &&
    state.svgs === 3 &&
    state.loading === 0 &&
    state.errors === 0
  );
}

function assertHelpReady(state) {
  assert(state.found, `the Help article is missing (${describeHelpState(state)})`);
  assert.equal(
    state.slug,
    HELP_SLUG,
    `expected the ${HELP_SLUG} Help article (${describeHelpState(state)})`,
  );
  assert.equal(
    state.svgs,
    3,
    `expected 3 ${HELP_SLUG} Mermaid diagrams (${describeHelpState(state)})`,
  );
  assert.equal(
    state.loading,
    0,
    `a ${HELP_SLUG} diagram is still loading (${describeHelpState(state)})`,
  );
  assert.equal(
    state.errors,
    0,
    `a ${HELP_SLUG} diagram failed to render (${describeHelpState(state)})`,
  );
}

async function waitForHelpDiagrams(page) {
  try {
    await waitFor(
      async () => helpDiagramsReady(await helpDiagramState(page)),
      { label: `the three ${HELP_SLUG} Mermaid diagrams`, timeout: 30_000 },
    );
  } catch (error) {
    const state = await helpDiagramState(page).catch(() => null);
    throw new Error(
      `Help ${HELP_SLUG} did not render three Mermaid diagrams ` +
        `(${describeHelpState(state)}): ${error.message}`,
      { cause: error },
    );
  }

  const state = await helpDiagramState(page);
  assertHelpReady(state);
  return state;
}

function assertHelpDiagramsInView(state, height) {
  for (const [index, rect] of state.rects.entries()) {
    assert(
      rect.left >= 0 && rect.right <= HELP_VIEWPORT_WIDTH,
      `Help diagram ${index + 1} is outside the ${HELP_VIEWPORT_WIDTH}px capture width`,
    );
    assert(
      rect.top >= 0 && rect.bottom <= height,
      `Help diagram ${index + 1} bottom ${Math.ceil(rect.bottom)}px exceeds the ${height}px capture height`,
    );
  }
}

async function fitHelpViewport(page) {
  let height = page.viewport()?.height ?? 950;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.evaluate((selector) => {
      const scroll = document.querySelector(`${selector} main`);
      if (scroll) scroll.scrollTop = 0;
    }, HELP_DIALOG);

    const state = await helpDiagramState(page);
    assertHelpReady(state);

    const needed = Math.ceil(
      Math.max(...state.rects.map((rect) => rect.bottom)) + HELP_BOTTOM_MARGIN,
    );
    if (needed > HELP_MAX_HEIGHT) {
      throw new Error(
        `Help diagrams need ${needed}px of capture height; the limit is ${HELP_MAX_HEIGHT}px. ` +
          'Reduce the Getting started content or raise HELP_MAX_HEIGHT deliberately.',
      );
    }
    if (needed <= height) {
      assertHelpDiagramsInView(state, height);
      return height;
    }

    height = needed;
    await page.setViewport({
      width: HELP_VIEWPORT_WIDTH,
      height,
      deviceScaleFactor: 2,
    });
  }

  throw new Error(`Help diagrams did not fit within ${HELP_MAX_HEIGHT}px after resizing`);
}

const FONT_PROBE_ATTRIBUTE = 'data-aps-font-probe';

/**
 * Tag every element that owns visible text so CDP can report the fonts behind
 * it. Kept self-contained because Puppeteer serializes this function for
 * `page.evaluate`; it must not read module-scope bindings. `CSS.getPlatformFontsForNode`
 * reports only the text a node owns, so containers and test-id wrappers are not
 * enough. Form values and placeholders are painted but are not text nodes, so
 * visible controls are tagged explicitly.
 */
function markFontProbeTextOwners(marker) {
  const doc = globalThis.document;
  if (!doc?.body) return 0;
  for (const element of doc.querySelectorAll(`[${marker}]`)) {
    element.removeAttribute(marker);
  }

  const owners = new Set();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.nodeValue ?? '').trim()) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest('script, style, noscript, template')) continue;
    if (parent.getClientRects().length === 0) continue;
    const style = doc.defaultView?.getComputedStyle(parent);
    if (style?.display === 'none' || style?.visibility === 'hidden') continue;
    owners.add(parent);
  }

  for (const control of doc.body.querySelectorAll('input, textarea, select')) {
    const value = typeof control.value === 'string' ? control.value : '';
    const placeholder = control.getAttribute('placeholder') ?? '';
    if (value.trim() === '' && placeholder.trim() === '') continue;
    if (control.getClientRects().length === 0) continue;
    const style = doc.defaultView?.getComputedStyle(control);
    if (style?.display === 'none' || style?.visibility === 'hidden') continue;
    owners.add(control);
  }

  let index = 0;
  for (const owner of owners) owner.setAttribute(marker, String(index++));
  return owners.size;
}

/** Remove the temporary markers so a probe cannot affect later layout or paint. */
function clearFontProbeMarkers(marker) {
  const doc = globalThis.document;
  if (!doc) return;
  for (const element of doc.querySelectorAll(`[${marker}]`)) {
    element.removeAttribute(marker);
  }
}

/**
 * Ask Chromium which platform fonts it actually used for visible UI text across
 * the current route. Every visible text owner is sampled, so a fallback on the
 * toolbar, a table, a chat bubble, Help copy, or a Mermaid label is reported
 * instead of only the brand title's glyphs. This stays diagnostic-only: an
 * unavailable probe returns null and must not fail an otherwise valid capture.
 */
async function platformFontsForPage(page) {
  let session;
  try {
    session = await page.createCDPSession();
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const marked = await page.evaluate(markFontProbeTextOwners, FONT_PROBE_ATTRIBUTE);
    if (marked === 0) return [];
    const { root } = await session.send('DOM.getDocument', { depth: 0 });
    const { nodeIds } = await session.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector: `[${FONT_PROBE_ATTRIBUTE}]`,
    });
    const families = new Set();
    for (const nodeId of nodeIds) {
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
      for (const font of fonts ?? []) {
        if ((font.glyphCount ?? 0) > 0 && font.familyName) {
          families.add(font.familyName);
        }
      }
    }
    return [...families].sort();
  } catch {
    return null;
  } finally {
    try {
      await page.evaluate(clearFontProbeMarkers, FONT_PROBE_ATTRIBUTE);
    } catch {
      // The page or browser is already gone; no markers left to clean.
    }
    if (session) {
      try {
        await session.detach();
      } catch {
        // The page or browser is already gone; nothing left to detach.
      }
    }
  }
}

async function readCaptureEnvironment(page, platformFonts) {
  return {
    chromeVersion: await browser.version(),
    platform: process.platform,
    arch: process.arch,
    viewport: page.viewport(),
    locale: SCREENSHOT_BROWSER_PINS.LANG,
    timezone: SCREENSHOT_BROWSER_PINS.TZ,
    platformFonts,
    flags: CAPTURE_BROWSER_ARGS,
    ...readHostExtras(),
  };
}

async function createCapturePage() {
  const page = await browser.newPage();
  // Pin the page clock before the app loads so its Usage window, relative ages,
  // and date defaults match the seeded rows on every run.
  await page.evaluateOnNewDocument(installPinnedDate, PINNED_NOW);
  await page.setViewport({ width: 1440, height: 950, deviceScaleFactor: 2 });
  return page;
}

async function prepareBoard(page, { base, seeded }) {
  await openRoute(page, base, 'Floor');

  const tagline = await page.evaluate(
    () => document.querySelector('[data-testid="brand-tagline"]')?.textContent?.trim() ?? '',
  );
  assert.notEqual(tagline, OLD_BRAND_TAGLINE, 'old tagline is still rendered');

  await waitFor(
    // Enumerate the lane ids exactly: the drag handle on each lane also uses a
    // column-* test id, and a future column-* hook must not inflate the count.
    () =>
      page.evaluate(
        ({ selector, count }) => document.querySelectorAll(selector).length === count,
        { selector: BOARD_COLUMN_SELECTOR, count: BOARD_COLUMN_LANES.length },
      ),
    { label: 'the six board columns' },
  );

  for (const id of seeded.requestIds.values()) {
    await page.waitForSelector(`[data-testid="request-card"][data-request-id="${id}"]`, {
      timeout: 10_000,
    });
  }
  await waitFor(
    () =>
      page.evaluate(() => document.querySelectorAll('[data-testid="request-card"]').length === 12),
    { label: 'the twelve staged cards' },
  );

  await page.waitForSelector('[data-testid="sidebar"]', { timeout: 10_000 });
  await page.waitForSelector('[data-testid="new-request"]', { visible: true, timeout: 10_000 });
  for (const id of Object.values(seeded.cellIds)) {
    await page.waitForSelector(`[data-testid="cell-option"][data-cell-id="${id}"]`, {
      timeout: 10_000,
    });
  }
}

async function prepareMaster(page, { base, seeded }) {
  await openRoute(
    page,
    `${base}/?cell=${encodeURIComponent(seeded.cellIds.work)}&master=1`,
    'cell master',
  );
  await page.waitForSelector('[data-testid="master-detail"]', { timeout: 15_000 });
  await page.waitForSelector('[data-testid="master-cron-loop"]', { visible: true, timeout: 15_000 });
  await page.waitForSelector('[data-testid="master-title"]', { visible: true, timeout: 10_000 });
  await page.waitForFunction(
    (name) => document.querySelector('[data-testid="master-title"]')?.textContent?.includes(name),
    { timeout: 10_000 },
    'Work repo',
  );
  await page.waitForSelector('[data-testid="master-policy"]', { visible: true, timeout: 10_000 });
  await page.waitForSelector('[data-testid="master-chat"]', { visible: true, timeout: 10_000 });
  await page.waitForSelector('[data-testid="master-chat-body"]', { visible: true, timeout: 10_000 });
  await page.waitForSelector(
    '[data-testid="master-schedule"][data-enabled="true"][data-interval-minutes="15"]',
    { visible: true, timeout: 10_000 },
  );
  await page.waitForFunction(
    ({ selector, message }) =>
      document.querySelector(selector)?.textContent?.includes(message) ?? false,
    { timeout: 20_000 },
    { selector: '[data-testid="master-chat-body"]', message: SEED_CHAT_MESSAGE },
  );
}

async function prepareRequest(page, { base, seeded }, { probe = false } = {}) {
  await openRoute(
    page,
    `${base}/?request=${encodeURIComponent(seeded.detailRequestId)}`,
    'request drawer',
  );
  await page.waitForSelector('[data-testid="request-detail"]', { timeout: 15_000 });
  await page.waitForSelector('[data-testid="request-title"]', { visible: true, timeout: 10_000 });
  // The request thread is a harness terminal. Show its structured transcript so
  // the seeded conversation is visible and byte-stable; a live TUI is not.
  await page.waitForSelector('[data-testid="request-harness-terminal"]', {
    visible: true,
    timeout: 15_000,
  });
  if (!probe) {
    // The capture pins the harness binary to /bin/false, so the session exits
    // immediately. Wait for that state so the PTY is quiescent and no live
    // session writes into the pane; the transcript view hides the header chrome.
    await page.waitForSelector(
      '[data-testid="request-harness-terminal"][data-phase="exited"]',
      { visible: true, timeout: 15_000 },
    );
  }
  // Toggle through the DOM so a stray overlay or a mid-render handler cannot
  // swallow the click; only press when the transcript is still closed.
  await waitFor(
    () =>
      page.evaluate(() => {
        const toggle = document.querySelector('[data-testid="request-transcript-toggle"]');
        if (!toggle) return false;
        if (toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
        return toggle.getAttribute('aria-pressed') === 'true';
      }),
    { label: 'the staged request transcript to open' },
  );
  await page.waitForSelector(
    '[data-testid="request-harness-terminal"][data-view="transcript"]',
    { visible: true, timeout: 15_000 },
  );
  await page.waitForFunction(
    ({ selector, message }) =>
      document.querySelector(selector)?.textContent?.includes(message) ?? false,
    { timeout: 20_000 },
    { selector: '[data-testid="request-harness-terminal"]', message: SEED_REQUEST_MESSAGE },
  );
  // The drawer header stays pinned; scroll to the thread so the staged
  // transcript is visible instead of only the metadata form. Reset every
  // scrollable ancestor first so a probe visit or browser scroll restoration
  // cannot leave the shot a couple of pixels off the first-run position.
  await page.evaluate(() => {
    const target = document.querySelector('[data-testid="request-harness-terminal"]');
    for (let element = target?.parentElement; element; element = element.parentElement) {
      if (element.scrollHeight > element.clientHeight) element.scrollTop = 0;
    }
    target?.scrollIntoView({ block: 'center' });
  });
}

async function prepareUsage(page, { base }) {
  await openRoute(page, `${base}/?page=usage`, 'Usage');
  await page.waitForSelector('[data-testid="usage-page"]', { visible: true, timeout: 15_000 });
  await page.waitForSelector('[data-testid="usage-summary"]', { visible: true, timeout: 15_000 });
  // The page opens on 30d; the canonical shot is the tighter 7d window, which
  // holds every staged turn.
  await page.click('[data-testid="usage-range"] [data-range="7d"]');
}

async function prepareScorecards(page, { base }) {
  await openRoute(page, `${base}/?page=scorecards`, 'Scorecards');
  await page.waitForSelector('[data-testid="scorecards-page"]', {
    visible: true,
    timeout: 15_000,
  });
  await waitFor(
    () =>
      page.evaluate(
        () => document.querySelectorAll('[data-testid="scorecard-report"]').length >= 2,
      ),
    { label: 'the staged scorecards' },
  );
}

async function prepareKb(page, { base }) {
  await openRoute(page, `${base}/?page=kb`, 'Knowledge base');
  await page.waitForSelector('[data-testid="kb-page"]', { visible: true, timeout: 15_000 });
  await waitFor(
    () =>
      page.evaluate(() => document.querySelectorAll('[data-testid="kb-entry"]').length >= 3),
    { label: 'the staged knowledge-base entries' },
  );
  await page.click('[data-testid="kb-entry"]');
  await page.waitForSelector('[data-testid="kb-article"]', { visible: true, timeout: 10_000 });
}

async function prepareSkills(page, { base }) {
  await openRoute(page, `${base}/?page=skills`, 'Skills');
  await page.waitForSelector('[data-testid="skills-page"]', { visible: true, timeout: 15_000 });
  await waitFor(
    () =>
      page.evaluate(() => document.querySelectorAll('[data-testid="skill-plugin"]').length === 2),
    { label: 'the two staged plugins' },
  );
}

async function prepareConfig(page, { base }) {
  await openRoute(page, `${base}/?page=config`, 'Config');
  await page.waitForSelector('[data-testid="config-heading"]', { visible: true, timeout: 15_000 });
  await page.waitForSelector('[data-testid="config-pricing"]', { visible: true, timeout: 15_000 });
  await page.evaluate(() => {
    document
      .querySelector('[data-testid="config-pricing"]')
      ?.scrollIntoView({ block: 'start' });
  });
}

async function prepareWizard(page, { base }) {
  await openRoute(page, base, 'cell wizard');
  await page.waitForSelector('[data-testid="new-cell"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="new-cell"]');
  await page.waitForSelector('[role="dialog"] [data-testid="cell-name"]', {
    visible: true,
    timeout: 15_000,
  });
  await page.waitForSelector('[role="dialog"] [data-testid="chat-panel"]', {
    visible: true,
    timeout: 30_000,
  });
}

async function prepareTerminal(page, { base }) {
  await openRoute(page, base, 'terminal');
  await page.waitForSelector('[data-testid="nav-terminal"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="nav-terminal"]');
  await page.waitForSelector('[data-testid="terminal-panel"]', {
    visible: true,
    timeout: 10_000,
  });
  await page.waitForSelector('[data-testid="terminal-body"]', { visible: true, timeout: 10_000 });
  await page.waitForFunction(
    (marker) =>
      document.querySelector('[data-testid="terminal-body"]')?.textContent?.includes(marker) ??
      false,
    { timeout: 20_000 },
    TERMINAL_MARKER,
  );
  await waitFor(
    async () =>
      (await page.evaluate(
        () =>
          document.querySelector('[data-testid="terminal-persistence"]')?.textContent?.trim() ??
          '',
      )) === TERMINAL_PERSISTENT_TEXT,
    { label: 'the persistent terminal status line' },
  );
  let fittedTerminal = { cols: 0, rows: 0 };
  await waitFor(
    async () => {
      fittedTerminal = await page.evaluate(() => {
        const body = document.querySelector('[data-testid="terminal-body"]');
        return {
          cols: Number(body?.getAttribute('data-cols') ?? 0),
          rows: Number(body?.getAttribute('data-rows') ?? 0),
        };
      });
      return fittedTerminal.cols >= SCREENSHOT_TERMINAL_COLS && fittedTerminal.rows > 0;
    },
    { label: `the terminal to fit at least ${SCREENSHOT_TERMINAL_COLS} columns` },
  );
  console.log(
    `terminal screenshot: fitted ${fittedTerminal.cols}×${fittedTerminal.rows} cells`,
  );
}

async function prepareHelp(page, { base }) {
  await openRoute(page, `${base}/?help=${encodeURIComponent(HELP_SLUG)}`, 'Help');
  await page.waitForSelector(HELP_DIALOG, { visible: true, timeout: 10_000 });
  await page.waitForSelector(`${HELP_ARTICLE}[data-slug="${HELP_SLUG}"]`, {
    visible: true,
    timeout: 10_000,
  });
  await waitForHelpDiagrams(page);
  helpCaptureHeight = await fitHelpViewport(page);
}

// The one route table used by both the font preflight and the committed
// capture. A screen added to the images must be added here, so its text can
// never be left out of the environment fingerprint.
const CAPTURE_ROUTES = Object.freeze([
  { name: 'board', prepare: prepareBoard, settleMs: 300 },
  { name: 'master', prepare: prepareMaster, settleMs: 750 },
  { name: 'request', prepare: prepareRequest, settleMs: 500 },
  { name: 'usage', prepare: prepareUsage, settleMs: 900 },
  { name: 'scorecards', prepare: prepareScorecards, settleMs: 500 },
  { name: 'kb', prepare: prepareKb, settleMs: 300 },
  { name: 'skills', prepare: prepareSkills, settleMs: 300 },
  { name: 'config', prepare: prepareConfig, settleMs: 300 },
  { name: 'wizard', prepare: prepareWizard, settleMs: 500 },
  {
    name: 'terminal',
    prepare: prepareTerminal,
    settleMs: 500,
    log: 'terminal screenshot: persistent daemon backend',
  },
  { name: 'help', prepare: prepareHelp, settleMs: 250 },
]);

async function nextPaint(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
}

/**
 * Sample every captured route before the first shot. The returned union is the
 * approved-record `fonts` field; any route whose CDP probe is unavailable makes
 * the whole result null so a partial font set can never be accepted.
 */
async function probePlatformFonts(page, context) {
  // Opening the request drawer normally clears the staged unchecked badge and
  // starts its harness terminal. The probe is read-only, so keep those writes
  // from crossing into the capture; its transcript still renders from the
  // clarify payload.
  let blockMutations = true;
  const onRequest = (request) => {
    const pathname = new URL(request.url()).pathname;
    const isProbeWrite =
      request.method() === 'POST' &&
      (pathname.endsWith('/seen') || pathname.endsWith('/harness-terminal/ensure'));
    if (blockMutations && isProbeWrite) {
      void request.abort();
      return;
    }
    void request.continue();
  };
  await page.setRequestInterception(true);
  page.on('request', onRequest);

  const samples = [];
  try {
    for (const route of CAPTURE_ROUTES) {
      await route.prepare(page, context, { probe: true });
      await waitForCaptureFonts(page);
      await nextPaint(page);
      samples.push(await platformFontsForPage(page));
    }
  } finally {
    blockMutations = false;
    try {
      await page.setRequestInterception(false);
    } catch {
      // The page or browser is already gone; the session is closing anyway.
    }
    page.off('request', onRequest);
  }
  return mergePlatformFonts(samples);
}

async function capture() {
  // The visible fixture root is shared by every capture on this host, so claim
  // it before the first side effect. A live holder means this run must not
  // delete or stage anything; the existing refused path skips publishing.
  const acquired = acquireScreenshotLock({
    lockPath: SCREENSHOT_FIXTURE_LOCK,
    log: (message) => console.error(message),
  });
  if (!acquired.ok) {
    for (const line of formatLockHeldLines(acquired)) console.error(line);
    process.exitCode = 1;
    return { refused: true };
  }
  fixtureLock = acquired.lock;

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const pins = screenshotPins(port);
  // Prove the daemon-owned terminal before deleting or creating any staged
  // state, so a bad pin cannot leave a partial refresh behind.
  assertScreenshotTerminalPins(pins, dataDir);
  const childEnv = buildPinnedEnv(process.env, pins);

  rmSync(demoRoot, { recursive: true, force: true });
  mkdirSync(terminalCwd, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });
  const seeded = seed();
  writeConfig();
  mkdirSync(shotsDir, { recursive: true });
  stage = createScreenshotStage({ shotsDir, targets: COMMITTED_SHOTS });
  const staged = Object.fromEntries(stage.targets.map((target) => [target.name, target.staged]));

  daemon = startDaemon(childEnv);
  server = startServer(childEnv);

  await waitFor(
    async () => {
      try {
        return (await fetch(`${base}/health`)).ok;
      } catch {
        return false;
      }
    },
    { label: 'the brain to listen' },
  );

  // The brain dials the daemon's pinned socket, so the capture must not stage a
  // PTY until the daemon is actually answering. The probe is API-authenticated
  // like every other /api route.
  await waitForTerminal(base);

  // Startup reconcile rewrites persisted `working` to `idle`; apply the staged
  // working card once the server is up.
  markWorking();

  // The terminal screenshot needs a live session with fixed output. Staging it
  // before the browser opens keeps the PTY buffer deterministic.
  await stageTerminal(base, port);

  // Keep the throwaway browser profile inside the preflighted hidden temp tree
  // so the temp-dir cleanup removes it after the browser closes.
  mkdirSync(browserProfileDir, { recursive: true });
  browser = await puppeteer.launch({
    headless: true,
    // The pinned build, not whatever Puppeteer would pick from its own cache;
    // its version is checked against the approved record below.
    executablePath,
    userDataDir: browserProfileDir,
    // Puppeteer's default handlers call process.exit(130/143) as soon as the
    // signal arrives, which would skip our async cleanup. Let the coordinator
    // own both signals instead.
    handleSIGINT: false,
    handleSIGTERM: false,
    env: buildPinnedEnv(process.env, SCREENSHOT_BROWSER_PINS),
    args: [...CAPTURE_BROWSER_ARGS],
  }).catch((error) => {
    throw new Error(
      `${error.message}\n  hint: run \`${chromeInstallCommand(approvedRecord?.chromeVersion)}\` ` +
        `(or set ${CHROME_PATH_ENV})`,
    );
  });
  let page = await createCapturePage();
  const context = { base, seeded };
  // Visit every captured route and sample its visible text before the first
  // shot, so the record covers all committed pages instead of one title glyphs.
  const platformFonts = await probePlatformFonts(page, context);
  // The probe's terminal visit persists "panel open" in localStorage, which
  // would otherwise stay open on every later shot. Clear it before the capture
  // page starts from the same clean browser state a first-run capture has.
  await page.evaluate(() => {
    try {
      window.localStorage.clear();
      window.sessionStorage.clear();
    } catch {
      // Storage can be unavailable in a locked-down profile; the app's default
      // state is still the clean one.
    }
  });
  await page.close();

  // The probe page is disposable: a fresh page keeps its scroll restoration,
  // pointer, focus, and layout state out of the committed captures.
  page = await createCapturePage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon')) {
      pageErrors.push(`console: ${message.text()}`);
    }
  });

  // Record what rendered these bytes before the first shot, then hold the run to
  // the approved record: a different Chrome build, OS family, or font set must
  // not silently rewrite the committed images.
  const environment = await readCaptureEnvironment(page, platformFonts);
  const fingerprint = createCaptureFingerprint(environment);
  console.log(formatCaptureEnvironment(environment));
  if (guard.acceptEnvironmentChange && fingerprint.fonts === null) {
    console.error(
      'screenshots: the platform-font probe failed, so this environment cannot be recorded;',
    );
    console.error('  fix the font probe (or install the pinned fonts) and rerun.');
    process.exitCode = 1;
    return { refused: true };
  }
  const mismatches = approvedRecord ? compareCaptureFingerprints(approvedRecord, fingerprint) : [];
  if (!approvedRecord) {
    console.log(
      `screenshots: no approved environment record yet; this run will create ${CAPTURE_ENVIRONMENT_FILE_LABEL}`,
    );
  } else if (mismatches.length === 0) {
    console.log(`screenshots: capture environment matches ${CAPTURE_ENVIRONMENT_FILE_LABEL}`);
  } else if (!guard.acceptEnvironmentChange) {
    for (const line of describeEnvironmentMismatches({ approved: approvedRecord, mismatches })) {
      console.error(line);
    }
    process.exitCode = 1;
    return { refused: true };
  } else {
    console.log('screenshots: accepting a new capture environment');
    for (const mismatch of mismatches) {
      console.log(`  ${mismatch.field}: expected ${mismatch.expected}, actual ${mismatch.actual}`);
    }
    console.log('  every committed image will be republished and the record rewritten');
  }

  if (guard.acceptEnvironmentChange) {
    const archive = resolveChromeArchivePin({
      approved: approvedRecord,
      chromeVersion: fingerprint.chromeVersion,
      platform: fingerprint.platform,
      arch: fingerprint.arch,
      revision: guard.chromeArchiveRevision,
      sha256: guard.chromeArchiveSha256,
    });
    if (!archive.ok) {
      for (const line of archive.lines) console.error(line);
      process.exitCode = 1;
      return { refused: true };
    }
    fingerprint.informational.chromeArchive = archive.archive;
  }

  for (const route of CAPTURE_ROUTES) {
    await route.prepare(page, context);
    if (route.log) console.log(route.log);
    await settle(route.settleMs);
    await captureStableShot(page, staged[route.name]);
  }

  if (pageErrors.length > 0) throw new Error(`browser errors:\n${pageErrors.join('\n')}`);

  return { fingerprint, mismatches };
}

const deadline = new Promise((_, reject) => {
  const timer = setTimeout(
    () => reject(new Error(`screenshot capture exceeded ${DEADLINE_MS / 60_000} minutes`)),
    DEADLINE_MS,
  );
  timer.unref();
});

try {
  const outcome = await Promise.race([capture(), deadline]);
  // A fingerprint refusal exits 1 without capturing or publishing anything, so
  // it must not fall through to the publish path.
  if (!outcome?.refused) {
    assert(stage, 'capture did not create a staging directory');
    const targets = stage.targets;
    const helpTarget = targets.find((target) => target.name === 'help');
    assert(helpTarget, 'the Help capture target is missing');
    const validateStaged = () => {
      for (const target of targets) {
        if (target === helpTarget) continue;
        assertPngSize(target, DESKTOP_SHOT_SIZE);
      }
      assertPngSize(helpTarget, {
        width: DESKTOP_SHOT_SIZE.width,
        height: helpCaptureHeight * 2,
      });
    };
    validateStaged();

    const comparisons = captureOutputDir ? null : compareScreenshotHashes({ targets });
    if (comparisons) {
      for (const line of describeScreenshotHashReport(comparisons)) console.log(line);
    }

    if (guard.checkUnchanged) {
      const problems = screenshotHashProblems(comparisons);
      if (problems.length > 0) {
        console.error('screenshots: --check-unchanged failed; nothing was written.');
        process.exitCode = 1;
      } else {
        console.log('screenshots: nothing was written (--check-unchanged).');
      }
    } else {
      commitScreenshots({
        stageDir: stage.dir,
        targets,
        validate: validateStaged,
      });
      for (const shot of COMMITTED_SHOTS) {
        if (captureOutputDir) {
          console.log(`captured ${shot.file}`);
        } else {
          console.log(`wrote ${path.relative(root, shot.file)}`);
        }
      }
      if (captureOutputDir) {
        console.log('screenshots: verification capture wrote nothing to docs/screenshots');
      }
      // The record follows the image commit: a failed capture can never leave a
      // fingerprint that describes images nobody published.
      if (guard.acceptEnvironmentChange) {
        if (approvedRecord && outcome.mismatches.length === 0) {
          console.log(
            `screenshots: ${CAPTURE_ENVIRONMENT_FILE_LABEL} already matches this environment`,
          );
        } else {
          writeApprovedEnvironment(outcome.fingerprint);
          console.log(`updated ${path.relative(root, DEFAULT_ENVIRONMENT_FILE)}`);
          console.log(
            '  update README.md with the new pinned archive URL, revision, and sha256 before committing',
          );
        }
      }
    }
  }
} catch (error) {
  console.error('screenshot capture failed:', error.message);
  for (const [label, logs] of [
    ['server', serverLogs],
    ['terminal daemon', daemonLogs],
  ]) {
    const text = tailLogs(logs);
    if (text === '') continue;
    console.error(`${label} log:`);
    console.error(text);
  }
  process.exitCode = 1;
} finally {
  await signalCleanup.run();
  signalCleanup.dispose();
  if (cleanupFailed && process.exitCode === undefined) process.exitCode = 1;
}
