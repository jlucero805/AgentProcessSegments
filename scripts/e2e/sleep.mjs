// One shared delay for the proof and stress scripts. Callers rely on the timer
// keeping the event loop alive, so do not add an `unref()` or fast path here.

/**
 * Resolve after `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
