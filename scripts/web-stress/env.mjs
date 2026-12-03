// Child environment for scripts/web-stress.mjs. Pure: no globals, no I/O.
//
// A stress run stays hermetic: buildPinnedEnv scrubs every inherited APS_* /
// SBOX_* / credential name. APS_TEST_MAX_WORKERS is the one deliberate
// exception, because a manual stress run should exercise the same Vitest
// worker cap as `npm test`. Everything else stays scrubbed, and an accepted-form
// typo fails here before npm or Vitest starts.
import { buildPinnedEnv } from '../e2e/env.mjs';

/**
 * The value to pin for the suite child, or undefined to leave it unset.
 *
 * Mirrors the Vitest configs: unset or empty means "use the config default";
 * `0`, `00`, and `off` are forwarded for the config to resolve as "Vitest's
 * default"; a positive safe integer is forwarded exactly. Anything else throws
 * a TypeError naming the variable so the runner fails fast.
 */
export function resolveStressMaxWorkers(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return undefined;
  if (value.toLowerCase() === 'off') return value;
  if (!/^\d+$/.test(value)) throw invalidValue(value);
  if (!Number.isSafeInteger(Number(value))) throw invalidValue(value);
  return value;
}

/**
 * Build the suite child env. NODE_ENV is always pinned; the worker override is
 * pinned only when the operator set a usable value, so an unset or empty value
 * leaves the config's capped default in charge.
 */
export function buildStressEnv(hostEnv, maxWorkers) {
  return buildPinnedEnv(
    hostEnv,
    maxWorkers === undefined
      ? { NODE_ENV: 'test' }
      : { NODE_ENV: 'test', APS_TEST_MAX_WORKERS: maxWorkers },
  );
}

function invalidValue(value) {
  return new TypeError(
    `invalid APS_TEST_MAX_WORKERS "${value}": expected a positive integer, "0", or "off"`,
  );
}
