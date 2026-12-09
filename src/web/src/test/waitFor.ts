import { vi } from 'vitest';

/**
 * Retrying UI waits for the web suite that survive fake timers.
 *
 * `@testing-library/dom`'s `waitFor` only detects Jest's fake timers
 * (`typeof jest !== 'undefined'`). Under Vitest it takes the real-timer path and
 * schedules its retry with whatever `setInterval` is installed at that moment, so
 * a case that fakes `setInterval` (the terminal reconciliation poll) or
 * `setTimeout` (the reconnect backoff) either never retries or never reaches its
 * timeout. `findBy*` queries delegate to that same `waitFor`.
 *
 * `vi.waitFor` uses the real timers captured before `vi.useFakeTimers()` for its
 * retry and overall timeout, and advances the fake clock by `interval` before
 * each retry, so fake-timer cases must wait through here.
 *
 * The 3 s default budget stays below Vitest's 5 s default case timeout, so a
 * failed wait surfaces its assertion error instead of "Test timed out", and below
 * the 5 s terminal poll, so a failing wait cannot advance the clock far enough to
 * fire an extra poll. Because every retry moves the fake clock by `interval`,
 * assert exact timer or poll counts only after an explicit `advance(...)`.
 */

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_INTERVAL_MS = 25;

/** Retry `assertion` until it passes, without depending on the installed timers. */
export function waitForUi<T>(
  assertion: () => T,
  options: { timeout?: number; interval?: number } = {},
): Promise<T> {
  return vi.waitFor(assertion, {
    timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    interval: options.interval ?? DEFAULT_INTERVAL_MS,
  });
}
