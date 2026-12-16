#!/usr/bin/env node
// Verify the deploy systemd unit with systemd-analyze. systemd-analyze exits 0
// for some unit-file defects (unknown keys, invalid values), so any diagnostic
// naming the unit is fatal here as well as a non-zero exit status. This wrapper
// also pins the reviewed sandboxing directives and the offline exposure
// ceiling: `npm run lint` is the only thing standing between the unit and a
// silent security regression.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const DEFAULT_UNIT = 'deploy/agent-process-segments.service';

// systemd-analyze --threshold is an integer percentage of the overall exposure
// level, so 48 means "must stay below 4.8". The reviewed unit scores 3.8 on
// systemd 259 (D114); the 1.0 headroom absorbs systemd version differences.
const SECURITY_THRESHOLD = 48;
const MIN_SECURITY_SYSTEMD = 250;

const USAGE = `Usage: node scripts/verify-systemd-unit.mjs [--unit <path>]

Runs systemd-analyze verify, checks the reviewed sandboxing directives, and
runs the offline security review on the deploy unit. Relative paths resolve
from ${repoRoot}; the default is ${DEFAULT_UNIT}.`;

/** Directives whose values are systemd booleans; ProtectHome also takes enum values. */
export const BOOLEAN_DIRECTIVES = new Set([
  'MemoryDenyWriteExecute',
  'PrivateNetwork',
  'PrivateUsers',
  'ProtectHome',
]);

/**
 * Canonical yes/no for every spelling systemd's parse_boolean accepts, so a synonym
 * cannot bypass a forbidden-value check. Unknown values (ProtectHome=read-only) pass
 * through unchanged.
 */
export function normalizeBoolean(value) {
  switch (value.toLowerCase()) {
    case '1':
    case 'yes':
    case 'y':
    case 'true':
    case 't':
    case 'on':
      return 'yes';
    case '0':
    case 'no':
    case 'n':
    case 'false':
    case 'f':
    case 'off':
      return 'no';
    default:
      return value;
  }
}

/** Sandboxing directives the deploy unit must set, with exact [Service] values. */
export const HARDENING_REQUIRED = {
  NoNewPrivileges: 'yes',
  PrivateTmp: 'yes',
  PrivateDevices: 'yes',
  ProtectProc: 'invisible',
  ProtectSystem: 'full',
  ProtectKernelTunables: 'yes',
  ProtectKernelModules: 'yes',
  ProtectControlGroups: 'yes',
  ProtectKernelLogs: 'yes',
  ProtectClock: 'yes',
  ProtectHostname: 'yes',
  KeyringMode: 'private',
  RestrictAddressFamilies: 'AF_UNIX AF_INET AF_INET6 AF_NETLINK',
  RestrictRealtime: 'yes',
  RestrictSUIDSGID: 'yes',
  LockPersonality: 'yes',
  SystemCallArchitectures: 'native',
  CapabilityBoundingSet: '',
  AmbientCapabilities: '',
  UMask: '0077',
};

/** Directives that must stay off: the brain needs the capability they remove. */
export const HARDENING_FORBIDDEN = {
  MemoryDenyWriteExecute: ['yes'],
  PrivateNetwork: ['yes'],
  PrivateUsers: ['yes'],
  ProtectHome: ['yes', 'read-only', 'tmpfs'],
  ProtectSystem: ['strict'],
  ProcSubset: ['pid'],
};

function fail(message) {
  console.error(`verify-systemd-unit: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  let unit = DEFAULT_UNIT;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--unit') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        fail('--unit needs a path');
      }
      unit = value;
      index += 1;
    } else if (arg.startsWith('--unit=')) {
      unit = arg.slice('--unit='.length);
      if (unit === '') fail('--unit needs a path');
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  return path.isAbsolute(unit) ? unit : path.join(repoRoot, unit);
}

/** Lines from `systemd-analyze` output that name the unit file under test. */
export function unitDiagnostics(output, unitPath) {
  return output.split('\n').filter((line) => line.startsWith(`${unitPath}:`));
}

/** Directives systemd accumulates across repeated assignments instead of replacing. */
export const LIST_DIRECTIVES = new Set([
  'ReadWritePaths',
  'ReadOnlyPaths',
  'InaccessiblePaths',
  'BindPaths',
  'BindReadOnlyPaths',
]);

/** All [Service] assignments per key, in file order; comments and other sections are ignored. */
export function serviceAssignments(unitText) {
  const assignments = new Map();
  let section = null;

  for (const rawLine of unitText.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1);
      continue;
    }
    if (section !== 'Service') continue;
    const equals = line.indexOf('=');
    if (equals === -1) continue;
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    const values = assignments.get(key);
    if (values === undefined) assignments.set(key, [value]);
    else values.push(value);
  }

  return assignments;
}

/** [Service] directives from unit text; the last assignment wins. */
export function serviceDirectives(unitText) {
  const directives = new Map();

  for (const [key, values] of serviceAssignments(unitText)) {
    directives.set(key, values[values.length - 1]);
  }

  return directives;
}

/** One directive's effective value: repeated list directives accumulate with spaces. */
export function effectiveDirectiveValue(assignments, key) {
  const values = assignments.get(key);
  if (values === undefined) return undefined;
  return LIST_DIRECTIVES.has(key) ? values.join(' ') : values[values.length - 1];
}

/** Problems with the reviewed sandboxing set, or [] when it matches. */
export function hardeningProblems(
  unitText,
  required = HARDENING_REQUIRED,
  forbidden = HARDENING_FORBIDDEN,
) {
  const assignments = serviceAssignments(unitText);
  const problems = [];

  for (const [key, expected] of Object.entries(required)) {
    const values = assignments.get(key);
    if (values === undefined) {
      problems.push(`missing ${key}=${expected}`);
      continue;
    }
    if (LIST_DIRECTIVES.has(key) && values.length > 1) {
      problems.push(`${key} is set ${values.length} times (expected one reviewed line)`);
      continue;
    }
    const value = effectiveDirectiveValue(assignments, key);
    if (value !== expected) {
      problems.push(`${key}=${value} (expected ${expected})`);
    }
  }
  for (const [key, values] of Object.entries(forbidden)) {
    const value = effectiveDirectiveValue(assignments, key);
    if (value === undefined) continue;
    const isBoolean = BOOLEAN_DIRECTIVES.has(key);
    const actual = isBoolean ? normalizeBoolean(value) : value;
    const blocked = isBoolean ? values.map((entry) => normalizeBoolean(entry)) : values;
    if (blocked.includes(actual)) {
      problems.push(`${key}=${value} is not allowed`);
    }
  }
  for (const key of LIST_DIRECTIVES) {
    if (key in required) continue;
    const values = assignments.get(key);
    if (values !== undefined && values.length > 1) {
      problems.push(`${key} is set ${values.length} times (list directives must be one line)`);
    }
  }

  return problems;
}

/** systemd major version from `systemd-analyze --version`, or null. */
export function systemdVersion(output) {
  const match = /^systemd\s+(\d+)/m.exec(output);
  return match === null ? null : Number(match[1]);
}

/** Roots systemd refuses for WorkingDirectory= when mount namespacing is active. */
export const BLOCKED_SYSTEMD_HOME_ROOTS = Object.freeze(['/dev', '/proc', '/sys']);

/** Fallbacks for a throwaway HOME when the current temp base is unsafe or unusable. */
export const SYSTEMD_HOME_FALLBACKS = Object.freeze(['/var/tmp', '/tmp']);

function normalizePosixPath(value) {
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** True when a canonical POSIX path is one of systemd's blocked roots or below one. */
export function isBlockedSystemdHome(candidate, roots = BLOCKED_SYSTEMD_HOME_ROOTS) {
  const normalized = normalizePosixPath(candidate);
  return roots.some((root) => {
    const normalizedRoot = normalizePosixPath(root);
    return (
      normalized === normalizedRoot ||
      normalized.startsWith(`${normalizedRoot === '/' ? '' : normalizedRoot}/`)
    );
  });
}

function blockedSystemdRoot(candidate) {
  return BLOCKED_SYSTEMD_HOME_ROOTS.find((root) => isBlockedSystemdHome(candidate, [root]));
}

/** Distinct temp-home bases in preference order: current temp, then /var/tmp and /tmp. */
export function tempHomeCandidates(
  tmpdir = os.tmpdir(),
  fallbacks = SYSTEMD_HOME_FALLBACKS,
) {
  const seen = new Set();
  const candidates = [];

  for (const base of [tmpdir, ...fallbacks]) {
    if (typeof base !== 'string' || base === '') continue;
    const normalized = normalizePosixPath(base);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
  }

  return candidates;
}

/** User-visible lines when no temp home outside systemd's blocked roots can be made. */
export function tempHomeFailureLines({ tmpdir, effectiveTmpdir, attempts }) {
  const tmpdirDescription =
    typeof tmpdir === 'string' && tmpdir !== ''
      ? `TMPDIR=${tmpdir}`
      : `TMPDIR is unset (os.tmpdir()=${effectiveTmpdir})`;

  return [
    'verify-systemd-unit: cannot create a safe temporary HOME for systemd-analyze',
    `verify-systemd-unit: ${tmpdirDescription}; a temp HOME must resolve outside /dev, /proc, and /sys`,
    ...attempts.map(
      ({ base, reason }) => `verify-systemd-unit: tried ${base}: ${reason}`,
    ),
  ];
}

function errorReason(error) {
  return error instanceof Error ? error.message : String(error);
}

function cleanupDirectory(target, remove) {
  try {
    remove(target);
    return '';
  } catch (error) {
    return `; cleanup failed: ${errorReason(error)}`;
  }
}

/**
 * Create a throwaway directory usable as HOME without tripping systemd's
 * WorkingDirectory= restriction. Every operation that touches the filesystem is
 * injectable so the path rules stay testable on non-Linux hosts.
 */
export function selectTempHome({
  candidates = tempHomeCandidates(),
  tmpdir = process.env.TMPDIR,
  effectiveTmpdir = os.tmpdir(),
  canonicalize = (target) => realpathSync(target),
  makeTemp = (base) => mkdtempSync(path.join(base, 'aps-systemd-unit-')),
  remove = (target) => rmSync(target, { recursive: true, force: true }),
  report = (line) => console.error(line),
} = {}) {
  const attempts = [];

  for (const base of candidates) {
    let canonicalBase;
    try {
      canonicalBase = canonicalize(base);
    } catch (error) {
      attempts.push({ base, reason: `cannot resolve base: ${errorReason(error)}` });
      continue;
    }

    if (isBlockedSystemdHome(canonicalBase)) {
      attempts.push({
        base,
        reason: `resolves at or below ${blockedSystemdRoot(canonicalBase)}`,
      });
      continue;
    }

    let created;
    try {
      created = makeTemp(canonicalBase);
    } catch (error) {
      attempts.push({
        base,
        reason: `cannot create directory: ${errorReason(error)}`,
      });
      continue;
    }

    let canonicalCreated;
    try {
      canonicalCreated = canonicalize(created);
    } catch (error) {
      const cleanup = cleanupDirectory(created, remove);
      attempts.push({
        base,
        reason: `cannot resolve created directory ${created}: ${errorReason(error)}${cleanup}`,
      });
      continue;
    }

    if (isBlockedSystemdHome(canonicalCreated)) {
      const cleanup = cleanupDirectory(created, remove);
      attempts.push({
        base,
        reason: `created directory resolves at or below ${blockedSystemdRoot(canonicalCreated)}${cleanup}`,
      });
      continue;
    }

    return canonicalCreated;
  }

  for (const line of tempHomeFailureLines({ tmpdir, effectiveTmpdir, attempts })) {
    report(line);
  }
  return null;
}

function displayPath(unitPath) {
  const relative = path.relative(repoRoot, unitPath);
  return relative.startsWith('..') ? unitPath : relative;
}

function formatLimit() {
  return (SECURITY_THRESHOLD / 10).toFixed(1);
}

function printOutput(output) {
  if (output.trim() === '') return;
  process.stderr.write(output.endsWith('\n') ? output : `${output}\n`);
}

function analyze(args, env) {
  return spawnSync('systemd-analyze', args, { encoding: 'utf8', env });
}

function spawnFailure(result) {
  if (!result.error) return false;
  if (result.error.code === 'ENOENT') {
    console.error(
      'verify-systemd-unit: systemd-analyze not found; install systemd (for example: sudo apt-get install systemd)',
    );
  } else {
    console.error(`verify-systemd-unit: ${result.error.message}`);
  }
  return true;
}

function verifyUnit(target, display, env) {
  const result = analyze(['verify', '--man=no', target], env);
  if (spawnFailure(result)) return 1;

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const diagnostics = unitDiagnostics(output, target);
  if (result.status !== 0 || diagnostics.length > 0) {
    printOutput(output);
    if (result.status !== 0) {
      console.error(`verify-systemd-unit: systemd-analyze verify failed for ${display}`);
    } else {
      console.error(`verify-systemd-unit: ${diagnostics.length} diagnostic(s) for ${display}`);
    }
    return 1;
  }

  console.log(`systemd-analyze verify: ${display} OK`);
  return 0;
}

function securityReview(target, display, env) {
  const version = analyze(['--version'], env);
  if (spawnFailure(version)) return 1;

  const major = systemdVersion(`${version.stdout ?? ''}${version.stderr ?? ''}`);
  if (major === null || major < MIN_SECURITY_SYSTEMD) {
    console.error(
      `verify-systemd-unit: systemd-analyze ${MIN_SECURITY_SYSTEMD} or newer is required for the security review; found ${major ?? 'unknown'}`,
    );
    return 1;
  }

  const result = analyze(
    [
      'security',
      '--offline=yes',
      '--user',
      '--man=no',
      `--threshold=${SECURITY_THRESHOLD}`,
      target,
    ],
    env,
  );
  if (spawnFailure(result)) return 1;

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    printOutput(output);
    console.error(
      `verify-systemd-unit: systemd-analyze security failed for ${display} (exposure limit ${formatLimit()})`,
    );
    console.error(
      `verify-systemd-unit: inspect with: systemd-analyze security --offline=yes --user ${display}`,
    );
    return 1;
  }

  const score = /Overall exposure level[^:]*:\s*([0-9]+(?:\.[0-9]+)?)/.exec(output);
  const measured = score === null ? `within limit ${formatLimit()}` : `${score[1]} (limit ${formatLimit()})`;
  console.log(`systemd-analyze security: ${measured} OK`);
  return 0;
}

function verify(target, display) {
  const temp = selectTempHome();
  if (temp === null) return 1;

  try {
    const runtimeDir = path.join(temp, 'run');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const env = {
      ...process.env,
      HOME: temp,
      XDG_CONFIG_HOME: path.join(temp, 'config'),
      XDG_DATA_HOME: path.join(temp, 'data'),
      XDG_RUNTIME_DIR: runtimeDir,
    };

    const verified = verifyUnit(target, display, env);
    if (verified !== 0) return verified;
    return securityReview(target, display, env);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main(argv) {
  const unitPath = parseArgs(argv);
  const display = displayPath(unitPath);

  let target;
  let text;
  try {
    // systemd-analyze prints the canonical path, which can differ from a
    // symlinked worktree path; match the same path it will report.
    target = realpathSync(unitPath);
    text = readFileSync(target, 'utf8');
  } catch {
    console.error(`verify-systemd-unit: unit file not found: ${display}`);
    return 1;
  }

  // Runs on every platform so a macOS lint run still catches a loosened unit.
  const problems = hardeningProblems(text);
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`verify-systemd-unit: unit hardening: ${problem}`);
    }
    console.error(
      'verify-systemd-unit: update the unit or HARDENING_REQUIRED in this script together',
    );
    return 1;
  }

  if (process.platform !== 'linux') {
    console.log('SKIPPED: systemd-analyze verify and security analysis require Linux');
    return 0;
  }

  return verify(target, display);
}

const invoked =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  process.exitCode = main(process.argv.slice(2));
}
