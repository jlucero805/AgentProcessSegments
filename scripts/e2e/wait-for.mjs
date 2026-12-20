// One polling policy for the proof scripts' readiness gates.
//
// Waiters check once immediately, then sleep `interval` after each failed or
// throwing check until the one-shot deadline passes. The check's truthy return
// value is passed back to the caller; false/undefined keeps polling. A thrown
// predicate error is retained and reported on timeout instead of aborting the
// wait. `failFast` runs before every check so a dead child can short-circuit
// with its own message, and `timeoutDetail` can append late-captured context
// (for example a child log) after a newline.
//
// The defaults are the screenshot and e2e budgets: 20 s, polled every 150 ms.
// Callers with a different existing budget pass it explicitly rather than
// introducing a second helper.
import { sleep as defaultSleep } from './sleep.mjs';

export async function waitFor(
  check,
  {
    label,
    timeout = 20_000,
    interval = 150,
    failFast,
    timeoutDetail,
    now = Date.now,
    sleep = defaultSleep,
  } = {},
) {
  const deadline = now() + timeout;
  let lastError;
  let sawError = false;

  while (now() < deadline) {
    const reason = failFast?.();
    if (reason) throw new Error(reason);

    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
      sawError = true;
    }

    await sleep(interval);
  }

  const errorSuffix = sawError
    ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    : '';
  let detailSuffix = '';
  if (timeoutDetail !== undefined) {
    const detail = typeof timeoutDetail === 'function' ? timeoutDetail() : timeoutDetail;
    detailSuffix = `\n${detail}`;
  }
  throw new Error(`timed out waiting for ${label}${errorSuffix}${detailSuffix}`);
}
