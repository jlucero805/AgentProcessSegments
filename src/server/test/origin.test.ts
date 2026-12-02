import { describe, expect, it } from 'vitest';
import { isAllowedOrigin } from '../src/http/origin.js';

const none: readonly string[] = [];

describe('isAllowedOrigin', () => {
  it('allows a request with no Origin (non-browser client)', () => {
    expect(isAllowedOrigin({ origin: undefined, host: '127.0.0.1:7391', allowedOrigins: none })).toBe(
      true,
    );
    expect(isAllowedOrigin({ origin: '', host: '127.0.0.1:7391', allowedOrigins: none })).toBe(true);
    expect(isAllowedOrigin({ origin: '   ', host: undefined, allowedOrigins: none })).toBe(true);
  });

  it('rejects opaque and malformed origins', () => {
    expect(isAllowedOrigin({ origin: 'null', host: '127.0.0.1:7391', allowedOrigins: none })).toBe(
      false,
    );
    expect(
      isAllowedOrigin({ origin: 'not a url', host: '127.0.0.1:7391', allowedOrigins: none }),
    ).toBe(false);
    expect(
      isAllowedOrigin({ origin: 'file:///tmp/a', host: '127.0.0.1:7391', allowedOrigins: none }),
    ).toBe(false);
    expect(
      isAllowedOrigin({
        origin: 'https://user:pass@example.com',
        host: 'example.com',
        allowedOrigins: none,
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin({
        origin: 'https://example.com/path',
        host: 'example.com',
        allowedOrigins: none,
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin({
        origin: 'https://example.com?q=1',
        host: 'example.com',
        allowedOrigins: none,
      }),
    ).toBe(false);
  });

  it('allows the same origin as the Host header', () => {
    expect(
      isAllowedOrigin({
        origin: 'http://127.0.0.1:7391',
        host: '127.0.0.1:7391',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'https://aps.example.ts.net',
        host: 'aps.example.ts.net',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'https://aps.example.ts.net:443',
        host: 'aps.example.ts.net',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'https://APS.Example.TS.net',
        host: 'aps.example.ts.net',
        allowedOrigins: none,
      }),
    ).toBe(true);
  });

  it('rejects a mismatched port or host', () => {
    expect(
      isAllowedOrigin({
        origin: 'http://127.0.0.1:5173',
        host: '127.0.0.1:7391',
        allowedOrigins: none,
      }),
    ).toBe(true); // both loopback, handled by the dev allowance below
    expect(
      isAllowedOrigin({
        origin: 'https://aps.example.ts.net:8443',
        host: 'aps.example.ts.net',
        allowedOrigins: none,
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin({
        origin: 'https://other.example',
        host: 'aps.example.ts.net',
        allowedOrigins: none,
      }),
    ).toBe(false);
  });

  it('allows the loopback Vite dev pair and IPv6 loopback', () => {
    expect(
      isAllowedOrigin({
        origin: 'http://127.0.0.1:5173',
        host: '127.0.0.1:7391',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'http://localhost:5173',
        host: '127.0.0.1:7391',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'http://[::1]:5173',
        host: '[::1]:7391',
        allowedOrigins: none,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'http://[::1]:5173',
        host: 'localhost:7391',
        allowedOrigins: none,
      }),
    ).toBe(true);
  });

  it('allows an explicit allowlist entry and rejects a miss', () => {
    const allowedOrigins = ['https://aps.example.ts.net', 'https://alt.example:8443'];
    expect(
      isAllowedOrigin({
        origin: 'https://aps.example.ts.net',
        host: '127.0.0.1:7391',
        allowedOrigins,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'https://alt.example:8443',
        host: '127.0.0.1:7391',
        allowedOrigins,
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin({
        origin: 'https://other.example',
        host: '127.0.0.1:7391',
        allowedOrigins,
      }),
    ).toBe(false);
  });

  it('denies an Origin when the Host header is missing', () => {
    expect(
      isAllowedOrigin({
        origin: 'https://aps.example.ts.net',
        host: undefined,
        allowedOrigins: none,
      }),
    ).toBe(false);
    expect(isAllowedOrigin({ origin: 'https://aps.example.ts.net', host: '', allowedOrigins: none })).toBe(
      false,
    );
  });
});
