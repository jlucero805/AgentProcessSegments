// Child environment for scripts/web-stress.mjs. Pure: no globals, no I/O.
//
// The stress runner must stay hermetic: buildPinnedEnv scrubs every inherited
// APS_* / SBOX_* / credential name. The worker cap is the one operator override
// that must reach the suite, so forward APS_TEST_MAX_WORKERS explicitly (the
// server Vitest config reads it). Validate here so a typo fails the runner
// before npm or Vitest starts instead of surfacing as a config-load error.
import { buildPinnedEnv } from '../e2e/env.mjs';

/**
 * The value to pin for the suite child, or undefined to leave it unset.
 *
 * Mirrors src/server/vitest-workers.ts: unset or empty means "use the config
 * default"; 0/off and positive integers are forwarded for the config to
 * resolve; anything else throws with a one-line message naming the variable.
 */
export function resolveStressMaxWorkers(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return undefined;
  if (value.toLowerCase() === 'off') return value;
  if (!/^\d+$/.test(value)) throw invalidValue(value);
  const workers = Number(value);
  if (!Number.isSafeInteger(workers)) throw invalidValue(value);
  return value;
}

/**
 * Build the suite child env. NODE_ENV is always pinned; APS_TEST_MAX_WORKERS is
 * pinned only when the operator set a usable value, so unset and empty keep the
 * server config's capped default. A caller that already resolved the override
 * passes it in, so the runner validates once and can report the same value.
 */
export function buildStressEnv(
  hostEnv,
  maxWorkers = resolveStressMaxWorkers(hostEnv.APS_TEST_MAX_WORKERS),
) {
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
