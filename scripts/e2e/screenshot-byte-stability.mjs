// Pure policy for the two-run screenshot byte-stability driver.
//
// scripts/screenshot-byte-stability.mjs runs scripts/screenshots.mjs twice with
// --output-dir pointing at separate throwaway directories, then compares the
// PNG names and SHA-256 hashes. Each capture gets its own TMPDIR so a host-temp
// leak into a visible fixture path fails the comparison instead of depending on
// the driver's environment. The normal capture path is untouched, so a
// verification run can never publish or overwrite docs/screenshots/. Keeping
// argument parsing, run classification, and the byte comparison here lets the
// node:test guard cover every branch without Puppeteer, Chrome, or a built tree.
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import path from 'node:path';
import { ALLOW_MISSING_PUPPETEER, OUTPUT_DIR } from './puppeteer.mjs';

export const STABILITY_RUNS = 2;
export const PUPPETEER_SKIP_PREFIX = 'screenshots: SKIPPED - puppeteer is not installed';
export const BYTE_STABILITY_USAGE =
  'usage: node scripts/screenshot-byte-stability.mjs [--allow-missing-puppeteer]';

function usageError(line) {
  return {
    ok: false,
    exitCode: 1,
    lines: [`screenshot byte stability: ${line}; ${BYTE_STABILITY_USAGE}`],
  };
}

/**
 * Accept only the deliberate Puppeteer opt-out, at most once and in any order.
 * Anything else is a typo, which must fail before a capture starts.
 */
export function parseByteStabilityArgs(argv) {
  const parsed = { allowMissing: false };
  for (const arg of argv) {
    if (arg !== ALLOW_MISSING_PUPPETEER) {
      return usageError(`unknown argument "${arg}"`);
    }
    if (parsed.allowMissing) return usageError(`${arg} given more than once`);
    parsed.allowMissing = true;
  }
  return { ok: true, allowMissing: parsed.allowMissing };
}

/** One verification capture's arguments; the output dir never points at the repo. */
export function buildByteStabilityCaptureArgs({ allowMissing = false, outputDir } = {}) {
  if (typeof outputDir !== 'string' || outputDir === '') {
    throw new TypeError('buildByteStabilityCaptureArgs needs an outputDir');
  }
  return [
    `${OUTPUT_DIR}=${outputDir}`,
    ...(allowMissing ? [ALLOW_MISSING_PUPPETEER] : []),
  ];
}

/**
 * Give one capture its own TMPDIR without mutating the driver's environment.
 * The two proof runs use different values so an edit that lets a host temp path
 * leak into the Skills or Terminal image fails the byte comparison.
 */
export function buildByteStabilityCaptureEnv({ hostEnv, runTemp } = {}) {
  if (!hostEnv || typeof hostEnv !== 'object' || Array.isArray(hostEnv)) {
    throw new TypeError('buildByteStabilityCaptureEnv: hostEnv must be an object');
  }
  if (typeof runTemp !== 'string' || runTemp.trim() === '') {
    throw new TypeError('buildByteStabilityCaptureEnv: runTemp must be a non-empty path');
  }
  if (!path.isAbsolute(runTemp)) {
    throw new TypeError('buildByteStabilityCaptureEnv: runTemp must be an absolute path');
  }
  return { ...hostEnv, TMPDIR: runTemp };
}

function combinedOutput(run) {
  return `${run?.stdout ?? ''}\n${run?.stderr ?? ''}`;
}

function errorDetails(error) {
  return {
    code: error?.code ?? null,
    message: error?.message ?? String(error),
  };
}

/**
 * Read and hash one run's PNG captures. A missing output directory is a normal
 * empty result so a clean exit that wrote nothing keeps its skip/unproven
 * classification; any other listing or file read error is reported instead of
 * being mistaken for no captures.
 */
export function readByteStabilityCaptureDir(dir, { fs = nodeFs } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, hashes: {} };
    return { ok: false, path: dir, error: errorDetails(error) };
  }

  const hashes = {};
  for (const name of [...entries].sort()) {
    if (!name.endsWith('.png')) continue;
    const file = path.join(dir, name);
    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch (error) {
      return { ok: false, path: file, error: errorDetails(error) };
    }
    hashes[name] = createHash('sha256').update(bytes).digest('hex');
  }
  return { ok: true, hashes };
}

function describeStatus(run) {
  if (run?.status === null || run?.status === undefined) {
    return run?.signal ? `was terminated by ${run.signal}` : 'did not exit normally';
  }
  return `exited ${run.status}`;
}

function describeCaptureDirFailure(captureDir) {
  const code = captureDir?.error?.code;
  const message = captureDir?.error?.message ?? 'unknown read error';
  const detail = code && !message.includes(code) ? `${code}: ${message}` : message;
  return `could not read capture path ${captureDir?.path ?? '<unknown>'}: ${detail}`;
}

/**
 * Classify one capture child. A clean exit with at least one PNG is a capture;
 * a clean exit with no files is a skip only when the operator asked for it, or
 * an unproven no-op that must fail. A capture-directory read failure fails the
 * run with the underlying filesystem error instead of looking like no captures.
 */
export function classifyByteStabilityRun(run, { allowMissing = false } = {}) {
  if (run?.status !== 0) return { kind: 'failed', detail: describeStatus(run) };
  const fileCount = Object.keys(run?.hashes ?? {}).length;
  if (fileCount > 0) return { kind: 'captured', fileCount };
  if (run?.captureDir?.ok === false) {
    return { kind: 'failed', detail: describeCaptureDirFailure(run.captureDir) };
  }

  const output = combinedOutput(run);
  if (output.includes(PUPPETEER_SKIP_PREFIX)) {
    return allowMissing
      ? { kind: 'skipped' }
      : {
          kind: 'failed',
          detail: 'puppeteer is missing; rerun without --allow-missing-puppeteer or install it',
        };
  }
  return { kind: 'unproven', detail: 'exited 0 without writing any captures' };
}

/**
 * Compare two capture directories by PNG name and SHA-256. Both runs must
 * produce the same non-empty set; a missing, extra, or different file fails.
 */
export function compareCaptureHashes(first, second) {
  const firstHashes = first ?? {};
  const secondHashes = second ?? {};
  const firstNames = Object.keys(firstHashes).sort();
  const secondNames = Object.keys(secondHashes).sort();
  if (firstNames.length === 0 && secondNames.length === 0) {
    return { ok: false, failures: ['no capture files were produced'] };
  }

  const failures = [];
  for (const name of firstNames) {
    if (!(name in secondHashes)) failures.push(`${name}: missing from run 2`);
  }
  for (const name of secondNames) {
    if (!(name in firstHashes)) failures.push(`${name}: missing from run 1`);
  }
  for (const name of firstNames) {
    if (name in secondHashes && firstHashes[name] !== secondHashes[name]) {
      failures.push(`${name}: bytes differ between runs`);
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Decide whether the completed runs prove byte stability. A failed run stops
 * the driver early, so a short run list is itself a failure; every skip needs
 * the explicit opt-out and a mixed skip/pass result proves nothing.
 */
export function evaluateByteStabilityRuns(
  runs,
  { allowMissing = false, plannedRuns = STABILITY_RUNS } = {},
) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return { ok: false, skipped: false, failures: ['no capture runs completed'] };
  }
  if (runs.length > plannedRuns) {
    return {
      ok: false,
      skipped: false,
      failures: [`expected at most ${plannedRuns} runs, received ${runs.length}`],
    };
  }

  const classified = runs.map((run, index) => ({
    index: index + 1,
    ...classifyByteStabilityRun(run, { allowMissing }),
  }));
  const failures = [];
  for (const item of classified) {
    if (item.kind === 'failed' || item.kind === 'unproven') {
      failures.push(`run ${item.index}/${plannedRuns} ${item.detail}`);
    }
  }

  const skippedRuns = classified.filter((item) => item.kind === 'skipped').length;
  const capturedRuns = classified.filter((item) => item.kind === 'captured').length;
  if (skippedRuns > 0 && capturedRuns > 0) {
    failures.push('one run skipped while another captured; a mixed result cannot prove stability');
  }
  if (failures.length === 0 && runs.length < plannedRuns) {
    failures.push(`only ${runs.length}/${plannedRuns} runs completed`);
  }
  if (failures.length === 0 && capturedRuns === plannedRuns) {
    for (const failure of compareCaptureHashes(runs[0].hashes, runs[1].hashes).failures) {
      failures.push(failure);
    }
  }

  if (failures.length > 0) {
    return { ok: false, skipped: skippedRuns > 0 && capturedRuns === 0, failures };
  }
  if (skippedRuns > 0) return { ok: true, skipped: true, failures: [] };
  return { ok: true, skipped: false, failures: [] };
}

/** Render the one summary the driver prints after both runs. */
export function formatByteStabilityReport(
  { ok, skipped, failures } = {},
  { plannedRuns = STABILITY_RUNS } = {},
) {
  if (ok && skipped) {
    return [
      'screenshot byte stability: SKIPPED - puppeteer is not installed; the check did not run.',
      '  a skipped check is not a pass; install puppeteer and rerun without --allow-missing-puppeteer.',
    ];
  }
  if (ok) {
    return [
      `screenshot byte stability: ${plannedRuns}/${plannedRuns} runs captured byte-identical images.`,
    ];
  }
  return [
    'screenshot byte stability: FAILED - two independent captures must produce identical bytes.',
    ...(failures?.length ? failures : ['the check did not complete']).map(
      (failure) => `  ${failure}`,
    ),
  ];
}
