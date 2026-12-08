// Resolves the Vitest worker cap. Kept pure and Node-free so the web and server
// Vitest configs and the manual stress runner's env helper can import it.
//
// Vitest defaults maxWorkers to availableParallelism() - 1. On a high-core,
// memory-constrained host that oversubscribes the box and surfaces as
// spawn/git/exec failures or jsdom out-of-memory kills instead of assertion
// failures. Cap the default and let an operator widen or remove it with
// APS_TEST_MAX_WORKERS.

export const DEFAULT_MAX_WORKERS = 4;

/**
 * Normalize the operator's override for forwarding.
 *
 * Returns the trimmed value (`0`, `00`, `off` in any case, or the digits) or
 * `undefined` when unset/empty. Throws for anything else. The Vitest configs
 * resolve the returned value to a number; the stress runner forwards it
 * verbatim so `0`/`off` still mean "leave maxWorkers unset".
 */
export function parseMaxWorkers(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return undefined;
  if (value.toLowerCase() === 'off') return value;
  if (!/^\d+$/.test(value)) throw invalidValue(raw ?? '');
  if (!Number.isSafeInteger(Number(value))) throw invalidValue(value);
  return value;
}

/** `undefined` means "leave maxWorkers unset" so Vitest uses its own default. */
export function resolveMaxWorkers(raw, cpus) {
  const value = parseMaxWorkers(raw);
  if (value === undefined) return Math.max(1, Math.min(DEFAULT_MAX_WORKERS, cpus));

  if (value.toLowerCase() === 'off') return undefined;
  const workers = Number(value);
  if (workers === 0) return undefined;
  return workers;
}

function invalidValue(value) {
  return new TypeError(
    `invalid APS_TEST_MAX_WORKERS "${value}": expected a positive integer, "0", or "off"`,
  );
}
