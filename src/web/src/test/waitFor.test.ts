import { describe, expect, it, vi } from 'vitest';
import { waitForUi } from './waitFor';

describe('waitForUi', () => {
  it('retries after a faked setInterval and settles a faked setTimeout', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      let ready = false;
      // Testing Library's waitFor would retry with this faked interval and never
      // re-check. vi.waitFor drives its retry with the saved real timers and
      // advances the fake clock, so the faked timeout fires within the wait.
      setTimeout(() => {
        ready = true;
      }, 50);

      const startedAt = Date.now();
      await waitForUi(() => expect(ready).toBe(true));
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the last assertion error when the budget runs out', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await expect(
        waitForUi(() => expect('never').toBe('ready'), { timeout: 100, interval: 10 }),
      ).rejects.toThrow(/to be 'ready'/);
    } finally {
      vi.useRealTimers();
    }
  });
});
