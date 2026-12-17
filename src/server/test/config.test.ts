import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpDir } from './tmp.js';
import { describe, expect, it } from 'vitest';
import {
  assertLoopbackBind,
  blankPathEnvNames,
  blankPathWarning,
  defaultAllowedHosts,
  isLoopbackAddress,
  isLoopbackHost,
  legacyPathWarning,
  loadConfig,
  parseAllowedHosts,
  parseAllowedOrigins,
  parsePort,
  parseTurnTimeoutMs,
  requestDir,
} from '../src/config.js';

function workspace() {
  const base = tmpDir('config');
  const home = path.join(base, 'home');
  mkdirSync(home, { recursive: true });
  return { base, home };
}

function writeFile(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{}');
}

const BLANK_PATH_ENV = {
  APS_DATA_DIR: '',
  APS_CONFIG: '',
  APS_PROCESS: '',
  APS_ERROR_LOG: '',
  APS_DB: '',
  APS_WEB_DIR: '',
  APS_DOCS_DIR: '',
  APS_PLUGINS_DIR: '',
  APS_TERMINAL_CWD: '',
  APS_TERMINAL_SOCKET: '',
  APS_HARNESS_BIN: '',
  APS_CLAUDE_BIN: '',
  APS_OPENCODE_BIN: '',
};

describe('harness config', () => {
  it('defaults to Claude and keeps the OpenCode fast model for later cells', () => {
    const { base, home } = workspace();
    const config = loadConfig({}, base, home);

    expect(config.harness).toBe('claude');
    expect(config.harnessBins).toEqual({ claude: 'claude', opencode: 'opencode' });
    expect(config.defaultModels).toEqual({
      claude: null,
      opencode: 'opencode-go/deepseek-v4.1-flash',
    });
    expect(config.defaultModels[config.harness]).toBeNull();
  });

  it('accepts OpenCode as the process default', () => {
    const { base, home } = workspace();
    const config = loadConfig({ APS_HARNESS: 'opencode' }, base, home);

    expect(config.harness).toBe('opencode');
    expect(config.defaultModels[config.harness]).toBe('opencode-go/deepseek-v4.1-flash');
  });

  it('rejects an unknown harness instead of silently choosing Claude', () => {
    const { base, home } = workspace();

    expect(() => loadConfig({ APS_HARNESS: 'claud' }, base, home)).toThrowError(
      /unknown APS_HARNESS "claud"/,
    );
  });

  it('targets each adapter binary and keeps the legacy default-only override', () => {
    const { base, home } = workspace();
    const config = loadConfig(
      {
        APS_CLAUDE_BIN: '/opt/claude',
        APS_OPENCODE_BIN: '/opt/opencode',
        APS_HARNESS_BIN: '/opt/default',
      },
      base,
      home,
    );
    expect(config.harnessBins).toEqual({
      claude: '/opt/claude',
      opencode: '/opt/opencode',
    });

    const legacy = loadConfig({ SBOX_HARNESS_BIN: '/opt/default' }, base, home);
    expect(legacy.harnessBins).toEqual({
      claude: '/opt/default',
      opencode: 'opencode',
    });

    const open = loadConfig(
      {
        APS_HARNESS: 'opencode',
        APS_CLAUDE_BIN: '/opt/claude',
        APS_HARNESS_BIN: '/opt/default',
      },
      base,
      home,
    );
    expect(open.harnessBins).toEqual({
      claude: '/opt/claude',
      opencode: '/opt/default',
    });
  });

  it('applies APS_DEFAULT_MODEL only to the process-default harness', () => {
    const { base, home } = workspace();
    const claude = loadConfig({ APS_DEFAULT_MODEL: 'claude-opus-5-5' }, base, home);
    expect(claude.defaultModels).toEqual({
      claude: 'claude-opus-5-5',
      opencode: 'opencode-go/deepseek-v4.1-flash',
    });

    const open = loadConfig(
      { APS_HARNESS: 'opencode', APS_DEFAULT_MODEL: 'opencode-go/custom' },
      base,
      home,
    );
    expect(open.defaultModels).toEqual({
      claude: null,
      opencode: 'opencode-go/custom',
    });

    const disabled = loadConfig({ APS_DEFAULT_MODEL: '' }, base, home);
    expect(disabled.defaultModels.claude).toBeNull();
    expect(disabled.defaultModels.opencode).toBe('opencode-go/deepseek-v4.1-flash');
  });
});

describe('brain lock config', () => {
  it('is off unless APS_BRAIN_LOCK is 1 or true', () => {
    const { base, home } = workspace();

    expect(loadConfig({}, base, home).brainLock).toBe(false);
    expect(loadConfig({ APS_BRAIN_LOCK: '' }, base, home).brainLock).toBe(false);
    expect(loadConfig({ APS_BRAIN_LOCK: '0' }, base, home).brainLock).toBe(false);
    expect(loadConfig({ APS_BRAIN_LOCK: 'yes' }, base, home).brainLock).toBe(false);
    expect(loadConfig({ APS_BRAIN_LOCK: '1' }, base, home).brainLock).toBe(true);
    expect(loadConfig({ APS_BRAIN_LOCK: 'true' }, base, home).brainLock).toBe(true);
    expect(loadConfig({ APS_BRAIN_LOCK: ' TRUE ' }, base, home).brainLock).toBe(true);
  });

  it('lets an explicitly blank APS value shadow the legacy alias', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      { APS_BRAIN_LOCK: '', SBOX_BRAIN_LOCK: '1' },
      base,
      home,
    );

    expect(config.brainLock).toBe(false);
  });
});

describe('loadConfig paths', () => {
  it('uses canonical defaults when neither name exists', () => {
    const { base, home } = workspace();

    const config = loadConfig({}, base, home);

    expect(config.dataDir).toBe(path.join(home, '.agent-process-segments'));
    expect(config.pluginsDir).toBe(path.join(home, '.agent-process-segments', 'plugins'));
    expect(config.configPath).toBe(
      path.join(home, '.config', 'agent-process-segments', 'config.json'),
    );
    expect(config.processPath).toBe(
      path.join(home, '.config', 'agent-process-segments', 'process.json'),
    );
    expect(config.errorLogPath).toBe(
      path.join(home, '.local', 'state', 'agent-process-segments', 'errors.log'),
    );
    expect(config.dbPath).toBe(path.join(base, 'agent-process-segments.sqlite'));
    expect(config.legacyPaths).toEqual([]);
  });

  it('prefers an existing legacy default and records it', () => {
    const { base, home } = workspace();
    const legacyData = path.join(home, '.sandbox-harness');
    const legacyConfig = path.join(home, '.config', 'sandbox-harness', 'config.json');
    const legacyProcess = path.join(home, '.config', 'sandbox-harness', 'process.json');
    const legacyError = path.join(home, '.local', 'state', 'sandbox-harness', 'errors.log');
    const legacyDb = path.join(base, 'sandbox-harness.sqlite');
    mkdirSync(legacyData, { recursive: true });
    writeFile(legacyConfig);
    writeFile(legacyProcess);
    writeFile(legacyError);
    writeFile(legacyDb);

    const config = loadConfig({}, base, home);

    expect(config.dataDir).toBe(legacyData);
    expect(config.pluginsDir).toBe(path.join(legacyData, 'plugins'));
    expect(config.configPath).toBe(legacyConfig);
    expect(config.processPath).toBe(legacyProcess);
    expect(config.errorLogPath).toBe(legacyError);
    expect(config.dbPath).toBe(legacyDb);
    expect(config.legacyPaths).toEqual([
      legacyData,
      legacyConfig,
      legacyProcess,
      legacyError,
      legacyDb,
    ]);
  });

  it('prefers the canonical default when both names exist', () => {
    const { base, home } = workspace();
    mkdirSync(path.join(home, '.sandbox-harness'), { recursive: true });
    mkdirSync(path.join(home, '.agent-process-segments'), { recursive: true });
    writeFile(path.join(home, '.config', 'sandbox-harness', 'config.json'));
    writeFile(path.join(home, '.config', 'agent-process-segments', 'config.json'));
    writeFile(path.join(home, '.config', 'sandbox-harness', 'process.json'));
    writeFile(path.join(home, '.config', 'agent-process-segments', 'process.json'));
    writeFile(path.join(home, '.local', 'state', 'sandbox-harness', 'errors.log'));
    writeFile(path.join(home, '.local', 'state', 'agent-process-segments', 'errors.log'));
    writeFile(path.join(base, 'sandbox-harness.sqlite'));
    writeFile(path.join(base, 'agent-process-segments.sqlite'));

    const config = loadConfig({}, base, home);

    expect(config.dataDir).toBe(path.join(home, '.agent-process-segments'));
    expect(config.configPath).toBe(
      path.join(home, '.config', 'agent-process-segments', 'config.json'),
    );
    expect(config.processPath).toBe(
      path.join(home, '.config', 'agent-process-segments', 'process.json'),
    );
    expect(config.errorLogPath).toBe(
      path.join(home, '.local', 'state', 'agent-process-segments', 'errors.log'),
    );
    expect(config.dbPath).toBe(path.join(base, 'agent-process-segments.sqlite'));
    expect(config.legacyPaths).toEqual([]);
  });

  it('lets an explicit env path win over either default', () => {
    const { base, home } = workspace();
    writeFile(path.join(home, '.config', 'sandbox-harness', 'config.json'));

    const config = loadConfig(
      {
        APS_DATA_DIR: '/explicit/data',
        APS_DB: ':memory:',
        APS_CONFIG: '/explicit/config.json',
      },
      base,
      home,
    );

    expect(config.dataDir).toBe('/explicit/data');
    expect(config.pluginsDir).toBe('/explicit/data/plugins');
    expect(config.dbPath).toBe(':memory:');
    expect(config.configPath).toBe('/explicit/config.json');
    expect(config.legacyPaths).toEqual([]);
  });
});

describe('terminal config', () => {
  it('defaults to the detached daemon socket under the data dir', () => {
    const { base, home } = workspace();
    const config = loadConfig({ APS_DATA_DIR: '/data' }, base, home);

    expect(config.terminalEnabled).toBe(true);
    expect(config.terminalDaemon).toBe(true);
    expect(config.terminalSocket).toBe(path.join('/data', 'terminal.sock'));
  });

  it('honours the in-process opt-out and an explicit socket path', () => {
    const { base, home } = workspace();
    const config = loadConfig(
      {
        APS_TERMINAL_DAEMON: '0',
        APS_TERMINAL_SOCKET: '/run/user/1000/aps-terminal.sock',
      },
      base,
      home,
    );

    expect(config.terminalDaemon).toBe(false);
    expect(config.terminalSocket).toBe('/run/user/1000/aps-terminal.sock');
  });
});

describe('blank path env overrides', () => {
  const blankPathEnv = (value = '') =>
    Object.fromEntries(Object.keys(BLANK_PATH_ENV).map((key) => [key, value]));

  it('ignores every blank path override and falls back to the defaults', () => {
    const { base, home } = workspace();
    const expected = loadConfig({}, base, home);

    const config = loadConfig(BLANK_PATH_ENV, base, home);

    expect(config.dataDir).toBe(expected.dataDir);
    expect(config.pluginsDir).toBe(expected.pluginsDir);
    expect(config.dbPath).toBe(expected.dbPath);
    expect(config.webDir).toBe(expected.webDir);
    expect(config.docsDir).toBe(expected.docsDir);
    expect(config.configPath).toBe(expected.configPath);
    expect(config.processPath).toBe(expected.processPath);
    expect(config.errorLogPath).toBe(expected.errorLogPath);
    expect(config.terminalCwd).toBe(expected.terminalCwd);
    expect(config.terminalSocket).toBe(expected.terminalSocket);
    expect(config.terminalDaemon).toBe(expected.terminalDaemon);
    expect(config.harnessBins).toEqual(expected.harnessBins);
    expect(config.legacyPaths).toEqual([]);
    expect(config.dataDir).not.toBe('');
    expect(config.pluginsDir).toBe(path.join(config.dataDir, 'plugins'));
    expect(requestDir(config, 'r1')).toBe(
      path.join(config.dataDir, 'requests', 'r1'),
    );
    expect(blankPathEnvNames(BLANK_PATH_ENV)).toEqual([
      'APS_CLAUDE_BIN',
      'APS_CONFIG',
      'APS_DATA_DIR',
      'APS_DB',
      'APS_DOCS_DIR',
      'APS_ERROR_LOG',
      'APS_HARNESS_BIN',
      'APS_OPENCODE_BIN',
      'APS_PLUGINS_DIR',
      'APS_PROCESS',
      'APS_TERMINAL_CWD',
      'APS_TERMINAL_SOCKET',
      'APS_WEB_DIR',
    ]);
  });

  it('ignores whitespace-only path overrides', () => {
    const { base, home } = workspace();
    const expected = loadConfig({}, base, home);

    const config = loadConfig(blankPathEnv('   '), base, home);

    expect(config.dataDir).toBe(expected.dataDir);
    expect(config.pluginsDir).toBe(expected.pluginsDir);
    expect(config.dbPath).toBe(expected.dbPath);
    expect(config.webDir).toBe(expected.webDir);
    expect(config.docsDir).toBe(expected.docsDir);
    expect(config.configPath).toBe(expected.configPath);
    expect(config.processPath).toBe(expected.processPath);
    expect(config.errorLogPath).toBe(expected.errorLogPath);
    expect(config.terminalCwd).toBe(expected.terminalCwd);
  });

  it('ignores blank XDG base dirs and falls back to home defaults', () => {
    const { base, home } = workspace();
    const expected = loadConfig({}, base, home);

    const config = loadConfig(
      { XDG_CONFIG_HOME: '', XDG_STATE_HOME: '' },
      base,
      home,
    );

    expect(config.configPath).toBe(expected.configPath);
    expect(config.processPath).toBe(expected.processPath);
    expect(config.errorLogPath).toBe(expected.errorLogPath);
    expect(path.isAbsolute(config.configPath)).toBe(true);
    expect(path.isAbsolute(config.processPath)).toBe(true);
    expect(path.isAbsolute(config.errorLogPath)).toBe(true);
  });

  it('ignores whitespace-only XDG base dirs', () => {
    const { base, home } = workspace();
    const expected = loadConfig({}, base, home);

    const config = loadConfig(
      { XDG_CONFIG_HOME: '   ', XDG_STATE_HOME: '   ' },
      base,
      home,
    );

    expect(config.configPath).toBe(expected.configPath);
    expect(config.processPath).toBe(expected.processPath);
    expect(config.errorLogPath).toBe(expected.errorLogPath);
  });

  it('falls back to existing legacy config and state dirs when XDG is blank', () => {
    const { base, home } = workspace();
    const legacyConfig = path.join(home, '.config', 'sandbox-harness');
    const legacyState = path.join(home, '.local', 'state', 'sandbox-harness');
    writeFile(path.join(legacyConfig, 'config.json'));
    writeFile(path.join(legacyConfig, 'process.json'));
    writeFile(path.join(legacyState, 'errors.log'));

    const config = loadConfig(
      { XDG_CONFIG_HOME: '', XDG_STATE_HOME: '' },
      base,
      home,
    );

    expect(config.configPath).toBe(path.join(legacyConfig, 'config.json'));
    expect(config.processPath).toBe(path.join(legacyConfig, 'process.json'));
    expect(config.errorLogPath).toBe(path.join(legacyState, 'errors.log'));
    expect(config.legacyPaths).toEqual([
      path.join(legacyConfig, 'config.json'),
      path.join(legacyConfig, 'process.json'),
      path.join(legacyState, 'errors.log'),
    ]);
  });

  it('keeps non-blank XDG base dirs verbatim', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      { XDG_CONFIG_HOME: '/srv/My Config', XDG_STATE_HOME: 'state dir' },
      base,
      home,
    );

    expect(config.configPath).toBe(
      path.join('/srv/My Config', 'agent-process-segments', 'config.json'),
    );
    expect(config.processPath).toBe(
      path.join('/srv/My Config', 'agent-process-segments', 'process.json'),
    );
    expect(config.errorLogPath).toBe(
      path.join('state dir', 'agent-process-segments', 'errors.log'),
    );
    expect(
      blankPathEnvNames({
        XDG_CONFIG_HOME: '/srv/My Config',
        XDG_STATE_HOME: 'state dir',
      }),
    ).toEqual([]);
  });

  it('does not let a blank APS_* value block an existing legacy data dir', () => {
    const { base, home } = workspace();
    const legacyData = path.join(home, '.sandbox-harness');
    mkdirSync(legacyData, { recursive: true });

    const config = loadConfig({ APS_DATA_DIR: '' }, base, home);

    expect(config.dataDir).toBe(legacyData);
    expect(config.pluginsDir).toBe(path.join(legacyData, 'plugins'));
    expect(config.legacyPaths).toEqual([legacyData]);
  });

  it('falls through a blank APS_* value to a non-blank SBOX_* alias', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      {
        APS_DATA_DIR: '',
        SBOX_DATA_DIR: '/legacy/data',
        APS_CONFIG: '',
        SBOX_CONFIG: '/legacy/config.json',
        APS_PROCESS: '',
        SBOX_PROCESS: '/legacy/process.json',
        APS_ERROR_LOG: '',
        SBOX_ERROR_LOG: '/legacy/errors.log',
        APS_DB: '',
        SBOX_DB: '/legacy/db.sqlite',
        APS_WEB_DIR: '',
        SBOX_WEB_DIR: '/legacy/web',
        APS_DOCS_DIR: '',
        SBOX_DOCS_DIR: '/legacy/docs',
        APS_PLUGINS_DIR: '',
        SBOX_PLUGINS_DIR: '/legacy/plugins',
        APS_TERMINAL_CWD: '',
        SBOX_TERMINAL_CWD: '/legacy/terminal',
        APS_CLAUDE_BIN: '',
        SBOX_CLAUDE_BIN: '/legacy/claude',
        APS_OPENCODE_BIN: '',
        SBOX_OPENCODE_BIN: '/legacy/opencode',
      },
      base,
      home,
    );

    expect(config.dataDir).toBe('/legacy/data');
    expect(config.configPath).toBe('/legacy/config.json');
    expect(config.processPath).toBe('/legacy/process.json');
    expect(config.errorLogPath).toBe('/legacy/errors.log');
    expect(config.dbPath).toBe('/legacy/db.sqlite');
    expect(config.webDir).toBe('/legacy/web');
    expect(config.docsDir).toBe('/legacy/docs');
    expect(config.pluginsDir).toBe('/legacy/plugins');
    expect(config.terminalCwd).toBe('/legacy/terminal');
    expect(config.harnessBins).toEqual({
      claude: '/legacy/claude',
      opencode: '/legacy/opencode',
    });
  });

  it('falls through a blank APS_HARNESS_BIN to the legacy alias', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      { APS_HARNESS_BIN: '', SBOX_HARNESS_BIN: '/legacy/default' },
      base,
      home,
    );

    expect(config.harnessBins).toEqual({
      claude: '/legacy/default',
      opencode: 'opencode',
    });
  });

  it('keeps non-blank values verbatim', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      {
        APS_DATA_DIR: 'data',
        APS_WEB_DIR: '/srv/My Web',
        APS_DOCS_DIR: 'docs',
        APS_DB: ':memory:',
      },
      base,
      home,
    );

    expect(config.dataDir).toBe('data');
    expect(config.pluginsDir).toBe(path.join('data', 'plugins'));
    expect(config.webDir).toBe('/srv/My Web');
    expect(config.docsDir).toBe('docs');
    expect(config.dbPath).toBe(':memory:');
    expect(
      blankPathEnvNames({
        APS_DATA_DIR: 'data',
        APS_WEB_DIR: '/srv/My Web',
        APS_DOCS_DIR: 'docs',
        APS_DB: ':memory:',
      }),
    ).toEqual([]);
  });

  it('reports only blank path names across both prefixes', () => {
    expect(
      blankPathEnvNames({
        APS_DATA_DIR: '',
        SBOX_DB: '   ',
        APS_WEB_DIR: '/web',
        APS_PORT: '',
        APS_DEFAULT_MODEL: '',
        APS_HARNESS: '',
        aps_data_dir: '',
        APS_CONFIG: undefined,
        PATH: '/usr/bin',
      }),
    ).toEqual(['APS_DATA_DIR', 'SBOX_DB']);
  });

  it('reports blank XDG base dirs alongside blank path overrides', () => {
    expect(
      blankPathEnvNames({
        XDG_CONFIG_HOME: '',
        XDG_STATE_HOME: '   ',
        APS_DATA_DIR: '',
        APS_PORT: '',
        XDG_CACHE_HOME: '',
        PATH: '/usr/bin',
      }),
    ).toEqual(['APS_DATA_DIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME']);
  });

  it('returns one warning line with names only', () => {
    expect(blankPathWarning([])).toBeNull();

    const warning = blankPathWarning(['APS_DATA_DIR', 'SBOX_DB']);

    expect(warning).toContain('APS_DATA_DIR, SBOX_DB');
    expect(warning).toContain('non-empty value');
    expect(warning?.includes('\n')).toBe(false);
  });

  it('does not mention APS_* for an XDG-only warning', () => {
    const warning = blankPathWarning(['XDG_CONFIG_HOME']);

    expect(warning).toContain('XDG_CONFIG_HOME');
    expect(warning).toContain('legacy location');
    expect(warning).not.toContain('APS_*');
  });
});

describe('origin and bind config', () => {
  it('defaults to no extra origins and no remote bind', () => {
    const { base, home } = workspace();
    const config = loadConfig({}, base, home);

    expect(config.allowedOrigins).toEqual([]);
    expect(config.allowRemoteBind).toBe(false);
  });

  it('recognizes loopback socket peers, including IPv4-mapped IPv6', () => {
    for (const address of ['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
      expect({ address, loopback: isLoopbackAddress(address) }).toEqual({
        address,
        loopback: true,
      });
    }
    for (const address of ['192.168.1.10', '203.0.113.5', '::2', '']) {
      expect({ address, loopback: isLoopbackAddress(address) }).toEqual({
        address,
        loopback: false,
      });
    }
  });

  it('parses, canonicalizes, and dedupes APS_ALLOWED_ORIGINS', () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins('')).toEqual([]);
    expect(parseAllowedOrigins(' , ')).toEqual([]);
    expect(
      parseAllowedOrigins(
        'https://APS.Example.ts.net, https://aps.example.ts.net/, https://alt.example:8443,http://plain.example:80',
      ),
    ).toEqual([
      'https://aps.example.ts.net',
      'https://alt.example:8443',
      'http://plain.example',
    ]);
  });

  it('rejects malformed APS_ALLOWED_ORIGINS entries', () => {
    for (const value of [
      'example.com',
      'ftp://example.com',
      'https://example.com/path',
      'https://example.com?q=1',
      'https://example.com#frag',
      'https://user:pass@example.com',
    ]) {
      expect(() => parseAllowedOrigins(value)).toThrow(/APS_ALLOWED_ORIGINS/);
    }
  });

  it('reads the origin and remote-bind overrides from the environment', () => {
    const { base, home } = workspace();
    const config = loadConfig(
      {
        APS_ALLOWED_ORIGINS: 'https://aps.example',
        SBOX_ALLOWED_ORIGINS: 'https://legacy.example',
        APS_ALLOW_REMOTE_BIND: '1',
        SBOX_ALLOW_REMOTE_BIND: '0',
      },
      base,
      home,
    );

    expect(config.allowedOrigins).toEqual(['https://aps.example']);
    expect(config.allowRemoteBind).toBe(true);
  });

  it('accepts only 1/true for the remote-bind flag', () => {
    const { base, home } = workspace();
    for (const value of ['1', 'true', ' TRUE ']) {
      expect(loadConfig({ APS_ALLOW_REMOTE_BIND: value }, base, home).allowRemoteBind).toBe(true);
    }
    for (const value of ['', '0', 'false', 'yes', 'on']) {
      expect(loadConfig({ APS_ALLOW_REMOTE_BIND: value }, base, home).allowRemoteBind).toBe(false);
    }
  });

  it('recognizes loopback host names and literals', () => {
    for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]', '0:0:0:0:0:0:0:1']) {
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: true });
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'brain.example', '']) {
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: false });
    }
  });

  it('refuses a non-loopback bind unless it is explicitly allowed', () => {
    expect(() => assertLoopbackBind('127.0.0.1', false)).not.toThrow();
    expect(() => assertLoopbackBind('localhost', false)).not.toThrow();
    expect(() => assertLoopbackBind('[::1]', false)).not.toThrow();
    expect(() => assertLoopbackBind('0.0.0.0', false)).toThrow(/APS_ALLOW_REMOTE_BIND/);
    expect(() => assertLoopbackBind('::', false)).toThrow(/APS_ALLOW_REMOTE_BIND/);
    expect(() => assertLoopbackBind('0.0.0.0', true)).not.toThrow();
    expect(() => assertLoopbackBind('brain.example', true)).not.toThrow();
  });

});

describe('host allowlist config', () => {
  it('parses, normalizes, and dedupes APS_ALLOWED_HOSTS', () => {
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts('')).toEqual([]);
    expect(parseAllowedHosts(' , ')).toEqual([]);
    expect(
      parseAllowedHosts(
        'EXAMPLE.com., brain.example, brain.example:443, [0:0:0:0:0:0:0:1]:7391, ::1',
      ),
    ).toEqual(['example.com', 'brain.example', 'brain.example:443', '[::1]:7391', '::1']);
  });

  it('rejects malformed APS_ALLOWED_HOSTS entries', () => {
    for (const value of [
      '*',
      '*.example.com',
      'https://example.com',
      'example.com/path',
      'example.com?q=1',
      'example.com#frag',
      'user@example.com',
      'exa mple.com',
      'example.com:0',
      'example.com:65536',
      'example.com:abc',
      'example.com:',
      '[::1',
      '[fe80::1%25eth0]',
    ]) {
      expect(() => parseAllowedHosts(value)).toThrow(/APS_ALLOWED_HOSTS/);
      expect(() => parseAllowedHosts(value)).toThrow(value);
    }
  });

  it('derives loopback, bind, origin, and explicit hosts in order', () => {
    expect(
      defaultAllowedHosts(
        'brain.example',
        ['https://public.example:8443', 'http://[::2]:5173'],
        ['alt.example'],
      ),
    ).toEqual([
      'localhost',
      '127.0.0.1',
      '::1',
      'brain.example',
      'public.example',
      '::2',
      'alt.example',
    ]);
  });

  it('skips wildcard binds and dedupes overlaps', () => {
    expect(defaultAllowedHosts('0.0.0.0', [])).toEqual(['localhost', '127.0.0.1', '::1']);
    expect(defaultAllowedHosts('::', [])).toEqual(['localhost', '127.0.0.1', '::1']);
    expect(
      defaultAllowedHosts('127.0.0.1', ['https://127.0.0.1:7391', 'https://example.com']),
    ).toEqual(['localhost', '127.0.0.1', '::1', 'example.com']);
  });

  it('loads the merged set and prefers APS over SBOX', () => {
    const { base, home } = workspace();
    const config = loadConfig(
      {
        APS_HOST: 'brain.example',
        APS_ALLOWED_ORIGINS: 'https://public.example',
        APS_ALLOWED_HOSTS: 'alt.example, secure.example:443',
        SBOX_ALLOWED_HOSTS: 'legacy.example',
      },
      base,
      home,
    );

    expect(config.allowedHosts).toEqual([
      'localhost',
      '127.0.0.1',
      '::1',
      'brain.example',
      'public.example',
      'alt.example',
      'secure.example:443',
    ]);
  });

  it('treats a blank APS value as no explicit entries', () => {
    const { base, home } = workspace();
    const config = loadConfig(
      { APS_ALLOWED_HOSTS: '', SBOX_ALLOWED_HOSTS: 'legacy.example' },
      base,
      home,
    );

    expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '::1']);
  });

  it('fails startup on a malformed explicit entry', () => {
    const { base, home } = workspace();

    expect(() =>
      loadConfig({ APS_ALLOWED_HOSTS: 'https://evil.example' }, base, home),
    ).toThrow(/APS_ALLOWED_HOSTS.*https:\/\/evil\.example/);
  });
});

describe('turn timeout config', () => {
  it('defaults to thirty minutes when the variable is unset', () => {
    const { base, home } = workspace();
    const config = loadConfig({}, base, home);

    expect(config.turnTimeoutMs).toBe(1_800_000);
    expect(parseTurnTimeoutMs(undefined)).toBe(1_800_000);
  });

  it('honors an in-range value above the old ten-minute default', () => {
    const { base, home } = workspace();
    const config = loadConfig({ APS_TURN_TIMEOUT_MS: '3600000' }, base, home);

    expect(config.turnTimeoutMs).toBe(3_600_000);
    expect(parseTurnTimeoutMs('1000')).toBe(1_000);
    expect(parseTurnTimeoutMs('14400000')).toBe(14_400_000);
  });

  it('rejects a malformed or out-of-range value instead of falling back', () => {
    const { base, home } = workspace();

    for (const value of ['', 'abc', '0', '-1', '1.5', '999', '14400001']) {
      expect(() => loadConfig({ APS_TURN_TIMEOUT_MS: value }, base, home)).toThrowError(
        /invalid APS_TURN_TIMEOUT_MS/,
      );
    }
  });
});

describe('port config', () => {
  it('defaults to 7391 when the variable is unset', () => {
    const { base, home } = workspace();
    const config = loadConfig({}, base, home);

    expect(config.port).toBe(7391);
    expect(config.brainUrl).toBe('http://127.0.0.1:7391');
    expect(parsePort(undefined)).toBe(7391);
  });

  it('accepts valid integer ports across the range', () => {
    const { base, home } = workspace();

    expect(parsePort('1')).toBe(1);
    expect(parsePort('8080')).toBe(8080);
    expect(parsePort('65535')).toBe(65_535);
    const config = loadConfig({ APS_PORT: '8080' }, base, home);
    expect(config.port).toBe(8080);
    expect(config.brainUrl).toBe('http://127.0.0.1:8080');
  });

  it('prefers APS_PORT over the legacy SBOX_PORT alias', () => {
    const { base, home } = workspace();
    const config = loadConfig({ APS_PORT: '8080', SBOX_PORT: '9090' }, base, home);

    expect(config.port).toBe(8080);
  });

  it('reads legacy SBOX_PORT when APS_PORT is unset', () => {
    const { base, home } = workspace();
    const config = loadConfig({ SBOX_PORT: '8080' }, base, home);

    expect(config.port).toBe(8080);
  });

  it('rejects a blank canonical port instead of falling back to SBOX_PORT', () => {
    const { base, home } = workspace();

    expect(() =>
      loadConfig({ APS_PORT: '', SBOX_PORT: '8080' }, base, home),
    ).toThrowError('invalid APS_PORT "": expected an integer between 1 and 65535');
  });

  it('rejects malformed or out-of-range ports', () => {
    const { base, home } = workspace();
    const invalid = [
      '',
      '   ',
      ' 8080 ',
      '+8080',
      'abc',
      '-1',
      '0',
      '65536',
      '8080.5',
      '1e3',
    ];

    for (const value of invalid) {
      expect(() => parsePort(value)).toThrowError(/invalid APS_PORT/);
      expect(() => loadConfig({ APS_PORT: value }, base, home)).toThrowError(
        /invalid APS_PORT/,
      );
    }
    expect(() => parsePort('65536')).toThrowError(
      'invalid APS_PORT "65536": expected an integer between 1 and 65535',
    );
  });
});

describe('loadConfig environment precedence', () => {  it('still reads every legacy SBOX_* variable', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      {
        SBOX_HOST: '0.0.0.0',
        SBOX_PORT: '1234',
        SBOX_DB: '/legacy/db.sqlite',
        SBOX_WEB_DIR: '/legacy/web',
        SBOX_DOCS_DIR: '/legacy/docs',
        SBOX_DATA_DIR: '/legacy/data',
        SBOX_PLUGINS_DIR: '/legacy/plugins',
        SBOX_BRAIN_URL: 'http://legacy:7391',
        SBOX_HARNESS: 'opencode',
        SBOX_HARNESS_BIN: '/legacy/opencode',
        SBOX_CLAUDE_BIN: '/legacy/claude',
        SBOX_OPENCODE_BIN: '/legacy/opencode-specific',
        SBOX_CONFIG: '/legacy/config.json',
        SBOX_PROCESS: '/legacy/process.json',
        SBOX_ERROR_LOG: '/legacy/errors.log',
        SBOX_ERROR_LOG_MAX_BYTES: '4096',
        SBOX_TURN_TIMEOUT_MS: '5000',
        SBOX_DEFAULT_MODEL: '',
        SBOX_TERMINAL: '0',
        SBOX_TERMINAL_CWD: '/legacy/terminal',
        SBOX_TERMINAL_DAEMON: '0',
        SBOX_TERMINAL_SOCKET: '/legacy/terminal.sock',
        SBOX_ALLOWED_ORIGINS: 'https://legacy.example',
        SBOX_ALLOW_REMOTE_BIND: '1',
      },
      base,
      home,
    );

    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(1234);
    expect(config.dbPath).toBe('/legacy/db.sqlite');
    expect(config.webDir).toBe('/legacy/web');
    expect(config.docsDir).toBe('/legacy/docs');
    expect(config.dataDir).toBe('/legacy/data');
    expect(config.pluginsDir).toBe('/legacy/plugins');
    expect(config.brainUrl).toBe('http://legacy:7391');
    expect(config.harness).toBe('opencode');
    expect(config.harnessBins).toEqual({
      claude: '/legacy/claude',
      opencode: '/legacy/opencode-specific',
    });
    expect(config.configPath).toBe('/legacy/config.json');
    expect(config.processPath).toBe('/legacy/process.json');
    expect(config.errorLogPath).toBe('/legacy/errors.log');
    expect(config.errorLogMaxBytes).toBe(4096);
    expect(config.turnTimeoutMs).toBe(5000);
    expect(config.defaultModels[config.harness]).toBeNull();
    expect(config.terminalEnabled).toBe(false);
    expect(config.terminalCwd).toBe('/legacy/terminal');
    expect(config.terminalDaemon).toBe(false);
    expect(config.terminalSocket).toBe('/legacy/terminal.sock');
    expect(config.allowedOrigins).toEqual(['https://legacy.example']);
    expect(config.allowRemoteBind).toBe(true);
  });

  it('prefers APS_* when both prefixes are present, including an empty model', () => {
    const { base, home } = workspace();

    const config = loadConfig(
      {
        APS_PORT: '2000',
        SBOX_PORT: '1000',
        APS_HARNESS: 'claude',
        SBOX_HARNESS: 'opencode',
        APS_DEFAULT_MODEL: '',
        SBOX_DEFAULT_MODEL: 'legacy-model',
        APS_TERMINAL: '1',
        SBOX_TERMINAL: '0',
      },
      base,
      home,
    );

    expect(config.port).toBe(2000);
    expect(config.harness).toBe('claude');
    expect(config.defaultModels[config.harness]).toBeNull();
    expect(config.terminalEnabled).toBe(true);
  });

  it('builds request directories under the selected data dir', () => {
    const { base, home } = workspace();
    const config = loadConfig({ APS_DATA_DIR: '/data' }, base, home);

    expect(requestDir(config, 'req-1')).toBe(path.join('/data', 'requests', 'req-1'));
  });

  it('returns one migration warning for legacy paths', () => {
    expect(legacyPathWarning([])).toBeNull();
    expect(legacyPathWarning(['/old/data', '/old/config.json'])).toContain(
      '/old/data, /old/config.json',
    );
    expect(legacyPathWarning(['/old/data'])).toContain('npm run migrate:paths');
  });
});
