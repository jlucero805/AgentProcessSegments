// Resolves the Vitest worker cap shared by the server and web configs.
//
// Vitest defaults maxWorkers to availableParallelism() - 1. On a high-core,
// memory-constrained host that oversubscribes the box and surfaces as
// spawn/git/exec failures or jsdom out-of-memory kills instead of assertion
// failures. Cap the default and let an operator widen or remove it with
// APS_TEST_MAX_WORKERS.

export const DEFAULT_MAX_WORKERS = 4;

/**
 * @param {string | undefined} raw
 * @param {number} cpus
 * @returns {number | undefined} `undefined` means "leave maxWorkers unset" so
 * Vitest uses its own default.
 */
export function resolveMaxWorkers(raw, cpus) {
  const value = raw?.trim() ?? '';
  if (value === '') return Math.max(1, Math.min(DEFAULT_MAX_WORKERS, cpus));

  if (value.toLowerCase() === 'off') return undefined;
  if (!/^\d+$/.test(value)) throw invalidValue(raw ?? '');

  const workers = Number(value);
  if (workers === 0) return undefined;
  if (!Number.isSafeInteger(workers)) throw invalidValue(value);
  return workers;
}

function invalidValue(value) {
  return new Error(
    `invalid APS_TEST_MAX_WORKERS "${value}": expected a positive integer, "0", or "off"`,
  );
}
