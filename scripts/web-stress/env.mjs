// Child environment for scripts/web-stress.mjs. Pure: no globals, no I/O.
//
// The stress runner must stay hermetic: buildPinnedEnv scrubs every inherited
// APS_* / SBOX_* / credential name. The worker cap is the one operator override
// that must reach the suite, so forward APS_TEST_MAX_WORKERS explicitly through
// the same parser the Vitest configs use. A typo fails the runner before npm or
// Vitest starts instead of surfacing as a config-load error.
import { buildPinnedEnv } from '../e2e/env.mjs';
import { parseMaxWorkers } from '../vitest-workers.mjs';

/**
 * Build the suite child env. NODE_ENV is always pinned; APS_TEST_MAX_WORKERS is
 * pinned only when the operator set a usable value, so unset and empty keep the
 * suites' capped default.
 */
export function buildStressEnv(hostEnv) {
  const maxWorkers = parseMaxWorkers(hostEnv.APS_TEST_MAX_WORKERS);
  return buildPinnedEnv(
    hostEnv,
    maxWorkers === undefined
      ? { NODE_ENV: 'test' }
      : { NODE_ENV: 'test', APS_TEST_MAX_WORKERS: maxWorkers },
  );
}
