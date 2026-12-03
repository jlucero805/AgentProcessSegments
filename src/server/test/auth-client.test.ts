import { describe, expect, it } from 'vitest';
import {
  authTokenPath,
  AuthTokenError,
  createAuthTokenProvider,
  readAuthTokenFile,
  requireAuthToken,
  resolveAuthToken,
  resolveDataDir,
  scrubAuthTokenEnv,
} from '../src/auth/client-token.js';

describe('client auth token helper', () => {
  it('resolves an explicit data dir before the canonical or legacy default', () => {
    expect(resolveDataDir({ APS_DATA_DIR: '/tmp/aps' }, '/home/me', () => false)).toBe('/tmp/aps');
    expect(resolveDataDir({ SBOX_DATA_DIR: '/tmp/legacy' }, '/home/me', () => false)).toBe(
      '/tmp/legacy',
    );
    expect(
      resolveDataDir({}, '/home/me', (file) => file === '/home/me/.sandbox-harness'),
    ).toBe('/home/me/.sandbox-harness');
    expect(resolveDataDir({}, '/home/me', () => false)).toBe('/home/me/.agent-process-segments');
  });

  it('prefers a non-blank APS token, then the legacy alias, then the file', () => {
    const options = {
      env: { APS_AUTH_TOKEN: '  aps-token  ', SBOX_AUTH_TOKEN: 'legacy-token' },
      dataDir: '/tmp/data',
      exists: () => true,
      readFile: () => 'file-token\n',
    };
    expect(resolveAuthToken(options)).toEqual({ token: 'aps-token', source: 'env' });
    expect(
      resolveAuthToken({ ...options, env: { APS_AUTH_TOKEN: '   ', SBOX_AUTH_TOKEN: 'legacy' } }),
    ).toEqual({ token: 'legacy', source: 'env' });
    expect(resolveAuthToken({ ...options, env: {} })).toEqual({
      token: 'file-token',
      source: 'file',
    });
  });

  it('reports a missing token without echoing a value', () => {
    expect(() =>
      requireAuthToken({ env: {}, dataDir: '/tmp/data', exists: () => false }),
    ).toThrow(AuthTokenError);
    try {
      requireAuthToken({ env: {}, dataDir: '/tmp/data', exists: () => false });
    } catch (error) {
      expect(String(error)).toContain('/tmp/data/auth-token');
      expect(String(error)).toContain('APS_AUTH_TOKEN');
      expect(String(error)).not.toContain('secret');
    }
  });

  it('reports an unreadable file by path and code', () => {
    expect(() =>
      readAuthTokenFile({
        env: {},
        dataDir: '/tmp/data',
        exists: () => true,
        readFile: () => {
          const error = new Error('denied');
          (error as NodeJS.ErrnoException).code = 'EACCES';
          throw error;
        },
      }),
    ).toThrow('/tmp/data/auth-token');
  });

  it('refreshes from the file and strips the token from child env', () => {
    const provider = createAuthTokenProvider({
      env: { APS_AUTH_TOKEN: 'env-token' },
      dataDir: '/tmp/data',
      exists: () => true,
      readFile: () => 'file-token\n',
    });
    expect(provider.token()).toEqual({ token: 'env-token', source: 'env' });
    expect(provider.refresh()).toEqual({ token: 'file-token', source: 'file' });
    expect(provider.tokenPath()).toBe(authTokenPath('/tmp/data'));
    expect(
      scrubAuthTokenEnv({
        PATH: '/bin',
        APS_AUTH_TOKEN: 'a',
        SBOX_AUTH_TOKEN: 'b',
      }),
    ).toEqual({ PATH: '/bin' });
  });
});
