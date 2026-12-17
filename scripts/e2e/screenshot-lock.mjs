// Serialize screenshot captures that share the pinned visible fixture root.
//
// D181 pins /tmp/aps-screenshots-demo, so every capture on a host rewrites the
// same plugins/ and repo/ tree before it renders. This module owns the sibling
// lock that keeps two runs from deleting each other's fixtures. Creation is
// exclusive (O_CREAT|O_EXCL), the payload records who holds it, and a lock is
// recoverable only when its same-host pid is gone or when it is older than a
// bounded age. A foreign host cannot have its pid probed, so its lock lives
// until the same age bound expires. Inspection brackets the read between two
// stats so a changing lock is never classified from mixed metadata, and stale
// recovery revalidates the classified snapshot immediately before unlinking so
// a successor keeps its lock. Release compares pid and start time for the same
// reason.
//
// The policy is synchronous and takes every side effect through a seam so
// scripts/e2e/screenshot-lock.test.mjs can prove it without Puppeteer, Chrome,
// or a build. scripts/screenshots.mjs calls it from capture() and from both
// cleanup paths.
import * as nodeFs from 'node:fs';
import os from 'node:os';

export const SCREENSHOT_LOCK_TOOL = 'scripts/screenshots.mjs';

// The capture itself is bounded by its five-minute deadline; fifteen minutes
// is safely past any live run, even one that is publishing images.
export const LOCK_MAX_AGE_MS = 15 * 60_000;

// writeFileSync creates and writes in one call, but a crash can still leave an
// empty or partial file. An unreadable lock younger than this is treated as a
// live writer that has not finished its first write.
export const LOCK_WRITE_GRACE_MS = 10_000;

const LOCK_MODE = 0o644;

function formatAge(ageMs) {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

/**
 * Whether a pid names a live process. EPERM means it exists and belongs to
 * someone else, which still counts as live.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

const SNAPSHOT_CHANGED = Symbol('screenshot-lock-snapshot-changed');

function readLockOnce(lockPath, fs) {
  try {
    const before = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8');
    const after = fs.statSync(lockPath);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) {
      return SNAPSHOT_CHANGED;
    }
    return { raw, mtimeMs: after.mtimeMs, dev: after.dev, ino: after.ino };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// Take a coherent snapshot of the lock, or null when it is gone. A lock whose
// identity or mtime changes across the read is retried once, then reported as
// unusable so callers refuse rather than classify mixed metadata.
function readLockSnapshot(lockPath, fs) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = readLockOnce(lockPath, fs);
    if (snapshot !== SNAPSHOT_CHANGED) return snapshot;
  }
  return SNAPSHOT_CHANGED;
}

function sameLockSnapshot(left, right) {
  return (
    left !== null &&
    left !== SNAPSHOT_CHANGED &&
    right !== null &&
    right !== SNAPSHOT_CHANGED &&
    left.raw === right.raw &&
    left.mtimeMs === right.mtimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

/**
 * Parse a lock payload. Anything that is not a complete holder record is
 * unreadable rather than trusted.
 *
 * @param {string} raw
 * @returns {{ pid: number, host: string, startedAt: string, tool: string | null } | null}
 */
export function parseScreenshotLock(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { pid, host, startedAt } = value;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (typeof host !== 'string' || host === '') return null;
  if (typeof startedAt !== 'string' || startedAt === '') return null;
  return { pid, host, startedAt, tool: typeof value.tool === 'string' ? value.tool : null };
}

/**
 * Classify an existing lock as live or stale.
 *
 * @param {object} options
 * @param {ReturnType<typeof parseScreenshotLock>} options.holder Parsed payload, or null.
 * @param {number} options.ageMs Lock age from its mtime.
 * @param {string} options.host Hostname of the run that is checking.
 * @param {(pid: number) => boolean} options.isPidAlive
 * @returns {'live' | 'stale'}
 */
export function classifyScreenshotLock({ holder, ageMs, host, isPidAlive }) {
  if (!holder) return ageMs < LOCK_WRITE_GRACE_MS ? 'live' : 'stale';
  // A clock skew that puts the mtime in the future must not erase a live lock.
  if (ageMs < 0) return 'live';
  if (ageMs >= LOCK_MAX_AGE_MS) return 'stale';
  if (holder.host !== host) return 'live';
  return isPidAlive(holder.pid) ? 'live' : 'stale';
}

/**
 * Acquire the capture lock. The lock file is created exclusively and written in
 * one call; an existing lock is reused only when it is provably stale, and
 * recovery revalidates the classified snapshot before removing it.
 *
 * @param {object} options
 * @param {string} options.lockPath
 * @param {() => number} [options.now]
 * @param {typeof nodeFs} [options.fs]
 * @param {string} [options.host]
 * @param {(pid: number) => boolean} [options.isPidAlive]
 * @param {number} [options.pid]
 * @param {(message: string) => void} [options.log]
 * @returns {{
 *   ok: true,
 *   lock: { lockPath: string, pid: number, host: string, startedAt: string },
 * } | {
 *   ok: false,
 *   lockPath: string,
 *   holder: ReturnType<typeof parseScreenshotLock>,
 *   ageMs: number,
 *   reason: 'held' | 'unreadable' | 'race',
 * }}
 */
export function acquireScreenshotLock({
  lockPath,
  now = Date.now,
  fs = nodeFs,
  host = os.hostname(),
  isPidAlive = defaultIsPidAlive,
  pid = process.pid,
  log = () => {},
} = {}) {
  if (typeof lockPath !== 'string' || lockPath === '') {
    throw new TypeError('acquireScreenshotLock needs a lockPath');
  }

  const startedAt = new Date(now()).toISOString();
  const payload = JSON.stringify({ tool: SCREENSHOT_LOCK_TOOL, pid, host, startedAt });
  const lock = { lockPath, pid, host, startedAt };

  const attempt = () => {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: LOCK_MODE });
      return { ok: true, lock };
    } catch (error) {
      if (error?.code === 'EEXIST') return null;
      throw error;
    }
  };

  const held = (existing, reason) => {
    const snapshot = existing && existing !== SNAPSHOT_CHANGED ? existing : null;
    const holder = snapshot ? parseScreenshotLock(snapshot.raw) : null;
    return {
      ok: false,
      lockPath,
      holder,
      ageMs: snapshot ? Math.max(0, now() - snapshot.mtimeMs) : 0,
      reason: reason ?? (holder ? 'held' : 'unreadable'),
    };
  };

  const first = attempt();
  if (first) return first;

  const existing = readLockSnapshot(lockPath, fs);
  if (existing === null || existing === SNAPSHOT_CHANGED) {
    // The holder released or changed between our EEXIST and this read. One
    // retry is enough; a second loss means another run owns the lock now.
    const retry = attempt();
    if (retry) return retry;
    return held(readLockSnapshot(lockPath, fs), 'race');
  }

  const holder = parseScreenshotLock(existing.raw);
  const ageMs = Math.max(0, now() - existing.mtimeMs);
  if (classifyScreenshotLock({ holder, ageMs, host, isPidAlive }) === 'live') {
    return held(existing);
  }

  const current = readLockSnapshot(lockPath, fs);
  if (!sameLockSnapshot(existing, current)) {
    // A successor replaced or removed the lock after we classified it stale.
    // Refuse instead of logging recovery, unlinking, or racing its creator.
    return held(current, 'race');
  }

  const who = holder
    ? `${holder.host === host ? `pid ${holder.pid}` : `host ${holder.host}`}, age ${formatAge(ageMs)}`
    : `unknown holder, age ${formatAge(ageMs)}`;
  log(`screenshots: recovering stale lock ${lockPath} (${who})`);

  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const retry = attempt();
  if (retry) return retry;
  return held(readLockSnapshot(lockPath, fs), 'race');
}

/**
 * Release a lock this run owns. Idempotent and best-effort: a missing file, an
 * unreadable payload, or a successor's lock all return false without throwing.
 *
 * @param {{ lockPath: string, pid: number, startedAt: string } | null} lock
 * @param {object} [options]
 * @param {typeof nodeFs} [options.fs]
 * @returns {boolean} Whether this call removed the lock.
 */
export function releaseScreenshotLock(lock, { fs = nodeFs } = {}) {
  if (!lock || typeof lock.lockPath !== 'string') return false;

  let raw;
  try {
    raw = fs.readFileSync(lock.lockPath, 'utf8');
  } catch {
    return false;
  }

  const holder = parseScreenshotLock(raw);
  if (!holder || holder.pid !== lock.pid || holder.startedAt !== lock.startedAt) return false;

  try {
    fs.unlinkSync(lock.lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * The lines scripts/screenshots.mjs prints when another capture holds the lock.
 *
 * @param {{
 *   lockPath: string,
 *   holder: ReturnType<typeof parseScreenshotLock>,
 *   ageMs: number,
 *   reason: 'held' | 'unreadable' | 'race',
 * }} result
 * @returns {string[]}
 */
export function formatLockHeldLines({ lockPath, holder, ageMs, reason }) {
  const lines = [`screenshots: another capture is using ${lockPath}`];
  if (holder) {
    lines.push(
      `  holder: pid ${holder.pid} on host ${holder.host}, ` +
        `started ${holder.startedAt} (${formatAge(ageMs)} ago)`,
    );
  } else {
    lines.push(`  holder: unknown (lock written ${formatAge(ageMs)} ago)`);
  }
  if (reason === 'race') {
    lines.push('  another capture claimed the lock while this run was starting');
  }
  lines.push('  wait for it to finish; if that process is gone, remove the lock file and rerun');
  return lines;
}
