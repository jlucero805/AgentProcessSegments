#!/usr/bin/env node
// Prove the committed screenshot capture is byte-stable across two independent runs.
//
// Each run executes scripts/screenshots.mjs with --output-dir pointing at a
// throwaway directory and its own TMPDIR. The capture still validates every PNG
// and refuses an unapproved environment, but it publishes into that directory
// instead of docs/screenshots/. The two different TMPDIR values prove the
// visible fixture paths do not inherit the host temp dir. The driver then
// compares the two directories by filename and SHA-256; any missing, extra, or
// different image fails.
//
//   npm run build
//   node scripts/screenshot-byte-stability.mjs
//
// The capture needs Puppeteer and the pinned Chrome build. A host without them
// fails unless --allow-missing-puppeteer is passed; that skip is loud and is not
// a pass. The clean-host smoke runs this after the build and before the publishing
// capture, so it never writes the committed images.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildByteStabilityCaptureArgs,
  buildByteStabilityCaptureEnv,
  classifyByteStabilityRun,
  evaluateByteStabilityRuns,
  formatByteStabilityReport,
  parseByteStabilityArgs,
  STABILITY_RUNS,
} from './e2e/screenshot-byte-stability.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const capturePath = path.join(root, 'scripts', 'screenshots.mjs');

function hashCaptureDir(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return {};
  }

  const hashes = {};
  for (const name of entries.sort()) {
    if (!name.endsWith('.png')) continue;
    const bytes = readFileSync(path.join(dir, name));
    hashes[name] = createHash('sha256').update(bytes).digest('hex');
  }
  return hashes;
}

const args = parseByteStabilityArgs(process.argv.slice(2));
if (!args.ok) {
  for (const line of args.lines) console.error(line);
  process.exit(args.exitCode);
}

const temp = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshot-byte-stability-'));
const runs = [];
try {
  for (let index = 1; index <= STABILITY_RUNS; index += 1) {
    const outputDir = path.join(temp, `run-${index}`);
    const runTemp = path.join(temp, `tmp-${index}`);
    mkdirSync(runTemp, { recursive: true });
    console.log(`screenshot byte stability: run ${index}/${STABILITY_RUNS}`);
    const result = spawnSync(
      process.execPath,
      [
        capturePath,
        ...buildByteStabilityCaptureArgs({
          allowMissing: args.allowMissing,
          outputDir,
        }),
      ],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        env: buildByteStabilityCaptureEnv({ hostEnv: process.env, runTemp }),
      },
    );
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      console.error(
        `screenshot byte stability: run ${index}/${STABILITY_RUNS} could not start: ` +
          result.error.message,
      );
    }

    const run = {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      hashes: hashCaptureDir(outputDir),
    };
    runs.push(run);

    const classification = classifyByteStabilityRun(run, {
      allowMissing: args.allowMissing,
    });
    if (classification.kind === 'failed' || classification.kind === 'unproven') break;
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

const outcome = evaluateByteStabilityRuns(runs, { allowMissing: args.allowMissing });
const report = formatByteStabilityReport(outcome);
const log = outcome.ok ? console.log : console.error;
for (const line of report) log(line);
if (!outcome.ok) process.exitCode = 1;
