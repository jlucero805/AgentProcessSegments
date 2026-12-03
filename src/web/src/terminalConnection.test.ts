import { describe, expect, it } from 'vitest';
import {
  reconnectDelay,
  shouldAutoReconnect,
  TERMINAL_INPUT_TOO_LARGE_CODE,
  TERMINAL_INPUT_TOO_LARGE_MESSAGE,
} from './terminalConnection';

describe('reconnectDelay', () => {
  it('backs off from 1 s to a capped 30 s', () => {
    expect([0, 1, 2, 3, 4, 5].map(reconnectDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000,
    ]);
    expect(reconnectDelay(6)).toBe(30_000);
    expect(reconnectDelay(50)).toBe(30_000);
  });

  it('treats invalid attempts as the first delay', () => {
    expect(reconnectDelay(-1)).toBe(1_000);
    expect(reconnectDelay(Number.NaN)).toBe(1_000);
  });
});

describe('shouldAutoReconnect', () => {
  it('does not retry a normal close, a missing session, an oversized input, or a terminal error', () => {
    expect(shouldAutoReconnect(1000)).toBe(false);
    expect(shouldAutoReconnect(1008)).toBe(false);
    expect(shouldAutoReconnect(TERMINAL_INPUT_TOO_LARGE_CODE)).toBe(false);
    expect(shouldAutoReconnect(1011)).toBe(false);
  });

  it('retries transport and restart closes', () => {
    for (const code of [1001, 1006, 1012, 1013, 1014]) {
      expect(shouldAutoReconnect(code)).toBe(true);
    }
  });
});

describe('oversized-input close', () => {
  it('names 1009 and explains that the paste was not sent', () => {
    expect(TERMINAL_INPUT_TOO_LARGE_CODE).toBe(1009);
    expect(TERMINAL_INPUT_TOO_LARGE_MESSAGE).toContain('paste too large');
    expect(TERMINAL_INPUT_TOO_LARGE_MESSAGE).toContain('input was not sent');
    expect(TERMINAL_INPUT_TOO_LARGE_MESSAGE).toContain('Reconnect');
  });
});
