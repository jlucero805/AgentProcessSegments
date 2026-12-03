import { describe, expect, it } from 'vitest';
import { isAllowedHost, normalizeHostEntry, parseHostHeader } from '../src/http/host.js';

describe('parseHostHeader', () => {
  it('parses and normalizes bare hosts, ports, and IPv6', () => {
    expect(parseHostHeader('EXAMPLE.com.')).toEqual({ hostname: 'example.com', port: '' });
    expect(parseHostHeader('example.com:00443')).toEqual({ hostname: 'example.com', port: '443' });
    expect(parseHostHeader('[::1]:7391')).toEqual({ hostname: '::1', port: '7391' });
    expect(parseHostHeader('[0:0:0:0:0:0:0:1]')).toEqual({ hostname: '::1', port: '' });
    expect(parseHostHeader('::1')).toEqual({ hostname: '::1', port: '' });
    expect(parseHostHeader(' 127.0.0.1:7391 ')).toEqual({
      hostname: '127.0.0.1',
      port: '7391',
    });
  });

  it('denies missing, blank, duplicated, and malformed values', () => {
    for (const value of [
      undefined,
      '',
      '   ',
      'a.example,b.example',
      'a.example:0',
      'a.example:65536',
      'a.example:abc',
      'a.example:',
      '[::1',
      '[::1]extra',
      'user@a.example',
      'a.example/path',
      'a.example?q=1',
      'a.example#frag',
      'exa mple.com',
      '*',
      '*.example.com',
      'https://a.example',
      '[fe80::1%25eth0]',
      'a..example',
    ]) {
      expect({ value, parsed: parseHostHeader(value) }).toEqual({ value, parsed: null });
    }
  });
});

describe('normalizeHostEntry', () => {
  it('canonicalizes case, trailing dots, ports, and IPv6', () => {
    expect(normalizeHostEntry('EXAMPLE.com.')).toBe('example.com');
    expect(normalizeHostEntry('brain.example:00443')).toBe('brain.example:443');
    expect(normalizeHostEntry('[0:0:0:0:0:0:0:1]')).toBe('::1');
    expect(normalizeHostEntry('[::1]:07391')).toBe('[::1]:7391');
    expect(normalizeHostEntry('::1')).toBe('::1');
  });

  it('returns null for malformed or non-exact entries', () => {
    for (const value of [
      '*',
      '*.example.com',
      'https://brain.example',
      'brain.example/path',
      'brain.example:0',
      'brain.example:65536',
      'brain.example:abc',
      '[fe80::1%25eth0]',
    ]) {
      expect({ value, entry: normalizeHostEntry(value) }).toEqual({ value, entry: null });
    }
  });
});

describe('isAllowedHost', () => {
  const hosts = ['localhost', '127.0.0.1', '::1', 'brain.example', 'secure.example:443'];

  it('matches exact names, case, trailing dots, and equivalent IPv6 forms', () => {
    expect(isAllowedHost('localhost', hosts)).toBe(true);
    expect(isAllowedHost('LOCALHOST.:7391', hosts)).toBe(true);
    expect(isAllowedHost('[0:0:0:0:0:0:0:1]:7391', hosts)).toBe(true);
    expect(isAllowedHost('brain.example', hosts)).toBe(true);
    expect(isAllowedHost('brain.example:8443', hosts)).toBe(true);
    expect(isAllowedHost('secure.example:443', hosts)).toBe(true);
    expect(isAllowedHost('secure.example:0443', hosts)).toBe(true);
  });

  it('does not let a port entry match a portless Host', () => {
    expect(isAllowedHost('secure.example', hosts)).toBe(false);
    expect(isAllowedHost('secure.example:8443', hosts)).toBe(false);
    expect(isAllowedHost('brain.example', ['brain.example:443'])).toBe(false);
  });

  it('rejects lookalikes, unknown names, and missing values', () => {
    expect(isAllowedHost('127.0.0.1.evil.com', hosts)).toBe(false);
    expect(isAllowedHost('brain.example.evil.com', hosts)).toBe(false);
    expect(isAllowedHost('evil.example', hosts)).toBe(false);
    expect(isAllowedHost(undefined, hosts)).toBe(false);
    expect(isAllowedHost('', hosts)).toBe(false);
    expect(isAllowedHost('   ', hosts)).toBe(false);
  });
});
