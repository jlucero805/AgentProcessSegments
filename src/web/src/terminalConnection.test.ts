import { describe, expect, it } from 'vitest';
import {
  MAX_RECONNECT_ATTEMPTS,
  reconnectDelay,
  shouldAutoReconnect,
} from './terminalConnection';

describe('reconnectDelay', () => {
  it('backs off from 500 ms to a capped 8 s', () => {
    expect([0, 1, 2, 3, 4].map(reconnectDelay)).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect(reconnectDelay(5)).toBe(8_000);
    expect(reconnectDelay(50)).toBe(8_000);
  });

  it('treats invalid attempts as the first delay', () => {
    expect(reconnectDelay(-1)).toBe(500);
    expect(reconnectDelay(Number.NaN)).toBe(500);
  });

  it('allows five attempts', () => {
    expect(MAX_RECONNECT_ATTEMPTS).toBe(5);
  });
});

describe('shouldAutoReconnect', () => {
  it('does not retry a normal close or a missing session', () => {
    expect(shouldAutoReconnect(1000)).toBe(false);
    expect(shouldAutoReconnect(1008)).toBe(false);
  });

  it('retries transport and restart closes', () => {
    for (const code of [1001, 1006, 1011, 1012, 1013, 1014]) {
      expect(shouldAutoReconnect(code)).toBe(true);
    }
  });
});
