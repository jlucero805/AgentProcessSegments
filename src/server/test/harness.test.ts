import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { modeOf, tmpDir, tmpRoot } from './tmp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EFFORT_LEVELS } from '../src/domain/request.js';
import type { HarnessSession } from '../src/clarify/harness.js';
import { isReportedTokenCount, isStaleSessionLocationFailure, reportedCost, tokenCount } from '../src/clarify/harness.js';
import { ClaudeHarness, claudeUserMcpServers } from '../src/clarify/harnesses/claude.js';
import {
  findIgnoredProjectOpencodeConfig,
  OpencodeHarness,
  OpencodeProcess,
  opencodeGlobalConfigDir,
  opencodeHarnessEnv,
  probeOpencodeModels,
  scrubOpencodeConfigEnv,
} from '../src/clarify/harnesses/opencode.js';
import { createHarnessRegistry } from '../src/clarify/harnesses/index.js';
import {
  HARDCODED_MODELS,
  HarnessModelCatalog,
  ModelCatalog,
} from '../src/clarify/models.js';
import { loadConfig } from '../src/config.js';

function workspace() {
  const base = tmpDir('harness');
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'repo');
  const dir = path.join(base, 'request');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { base, home, cwd, dir };
}

function requestSession(dir: string, cwd: string): HarnessSession {
  return {
    scope: 'request',
    requestId: 'req-1',
    dir,
    cwd,
    sessionId: null,
    model: null,
    effort: null,
    pluginDirs: [],
  };
}

function errorSink() {
  return { error: vi.fn() };
}

/** Long CLI flags that mention cache; path and model values are not flags. */
function cacheFlags(args: readonly string[]): string[] {
  return args.filter((arg) => arg.startsWith('--') && arg.toLowerCase().includes('cache'));
}

/**
 * Warnings caused by this file's fixtures.
 *
 * Preparation walks from the fixture cwd to the filesystem root, so a stray
 * project config on the host (for example `/tmp/opencode.json`) warns once per
 * process even though no fixture created it. `warnOnce` is process-global, so
 * without this filter the result would also depend on test order. Drop
 * project-config warnings for paths outside the fixture temp root; keep every
 * other warning untouched.
 */
function fixtureWarnings(calls: ReadonlyArray<readonly unknown[]>): string[] {
  const root = tmpRoot();
  return calls
    .map((call) => String(call[0]))
    .filter(
      (message) =>
        !message.startsWith('ignoring project OpenCode config at ') || message.includes(root),
    );
}

function opencodeConfigDir(home: string): string {
  return path.join(home, '.config', 'opencode');
}

/** Mirrors the harness module's private candidate list; directories must not count. */
const projectConfigNames = [
  'opencode.json',
  'opencode.jsonc',
  path.join('.opencode', 'opencode.json'),
  path.join('.opencode', 'opencode.jsonc'),
] as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('LineProcess', () => {
  it('delivers stdout and complete stderr lines while keeping the recent buffer', async () => {
    const { cwd } = workspace();
    const proc = new ClaudeHarness(process.execPath).spawn({
      cmd: process.execPath,
      args: [
        '-e',
        "process.stdout.write('{\"ok\":true}\\n'); process.stderr.write('warn one\\nwarn two\\n');",
      ],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: string[] = [];
    const stderr: string[] = [];
    proc.onLine((line) => lines.push(line));
    proc.onStderr((line) => stderr.push(line));

    await new Promise<void>((resolve) => proc.onExit(() => resolve()));
    await new Promise((resolve) => setImmediate(resolve));

    expect(lines).toContain('{"ok":true}');
    expect(stderr).toEqual(['warn one', 'warn two']);
    expect(proc.recentStderr()).toBe('warn one\nwarn two');
  }, 30_000);
});

describe('ClaudeHarness', () => {
  it('merges user, local, and project MCP servers into the generated config', async () => {
    const { base, home, cwd } = workspace();
    const dir = path.join(base, '.cache', 'request');
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { user: { type: 'stdio', command: 'node', args: ['user.js'], env: {} } },
        projects: {
          [cwd]: { mcpServers: { local: { command: 'node', args: ['local.js'] } } },
        },
      }),
    );
    writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { project: { command: 'node', args: ['project.js'] } } }),
    );

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);
    const command = await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: 'sess-9',
      model: 'claude-opus-5-5',
      effort: 'high',
      pluginDirs: ['/plugins/a'],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(
      expect.arrayContaining(['aps', 'user', 'local', 'project']),
    );
    expect(config.mcpServers.aps.env).toEqual({
      APS_BRAIN_URL: 'http://brain:7391',
      APS_REQUEST_ID: 'req-1',
      APS_SESSION_SCOPE: 'request',
    });
    expect(Object.keys(config.mcpServers.aps.env).some((key) => key.startsWith('SBOX_'))).toBe(
      false,
    );

    const allowed = command.args[command.args.indexOf('--allowedTools') + 1];
    expect(allowed).toContain('Bash');
    expect(allowed).toContain('mcp__aps__update_request');
    expect(allowed).toContain('mcp__user__*');
    expect(allowed).toContain('mcp__local__*');
    expect(allowed).toContain('mcp__project__*');
    expect(command.args).toEqual(
      expect.arrayContaining([
        '--mcp-config',
        path.join(dir, 'mcp-config.json'),
        '--strict-mcp-config',
        '--resume',
        'sess-9',
        '--model',
        'claude-opus-5-5',
        '--effort',
        'high',
        '--plugin-dir',
        '/plugins/a',
      ]),
    );
    expect(command.cwd).toBe(cwd);
    expect(command.env).toMatchObject({ CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1' });
    // Claude Code owns cache breakpoints; the harness must not invent a flag.
    expect(cacheFlags(command.args)).toEqual([]);
  });

  it('keeps the bundled aps server when the user also defines one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(
      userFile,
      JSON.stringify({
        mcpServers: {
          aps: { command: 'user-aps', args: ['user.js'] },
          user: { command: 'node', args: ['user.js'] },
        },
      }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.aps.command).toBe(process.execPath);
    expect(config.mcpServers.aps.args[0]).toContain('mcp/server.js');
    expect(config.mcpServers.user.command).toBe('node');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('aps');
    expect(warn.mock.calls[0]?.[0]).toContain(userFile);
    expect(warn.mock.calls[0]?.[0]).toContain('user MCP server');
  });

  it('names the config file that supplied the overridden aps server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { aps: { command: 'user-aps' } } }),
    );
    const projectFile = path.join(cwd, '.mcp.json');
    writeFileSync(
      projectFile,
      JSON.stringify({ mcpServers: { aps: { command: 'project-aps' } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(projectFile);
    expect(warn.mock.calls[0]?.[0]).toContain('project MCP server');
    expect(warn.mock.calls[0]?.[0]).not.toContain('user MCP server');
  });

  it('prefers local scope over project scope for a same-named server', () => {
    const { home, cwd } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(
      userFile,
      JSON.stringify({
        mcpServers: {
          shared: { command: 'user-shared' },
          'user-only': { command: 'user-only' },
        },
        projects: {
          [cwd]: { mcpServers: { shared: { command: 'local-shared' } } },
        },
      }),
    );
    writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'project-shared' } } }),
    );

    const loaded = claudeUserMcpServers(home, cwd);

    expect(loaded.servers['shared']).toEqual({ command: 'local-shared' });
    expect(loaded.sources.get('shared')).toEqual({ file: userFile, scope: 'local' });
    expect(loaded.servers['user-only']).toEqual({ command: 'user-only' });
    expect(loaded.sources.get('user-only')).toEqual({ file: userFile, scope: 'user' });
  });

  it('prefers project scope over user scope for a same-named server', () => {
    const { home, cwd } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(
      userFile,
      JSON.stringify({ mcpServers: { shared: { command: 'user-shared' } } }),
    );
    const projectFile = path.join(cwd, '.mcp.json');
    writeFileSync(
      projectFile,
      JSON.stringify({ mcpServers: { shared: { command: 'project-shared' } } }),
    );

    const loaded = claudeUserMcpServers(home, cwd);

    expect(loaded.servers['shared']).toEqual({ command: 'project-shared' });
    expect(loaded.sources.get('shared')).toEqual({ file: projectFile, scope: 'project' });
  });

  it('names the winning local file when a local aps entry beats the project one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(
      userFile,
      JSON.stringify({
        projects: { [cwd]: { mcpServers: { aps: { command: 'local-aps' } } } },
      }),
    );
    const projectFile = path.join(cwd, '.mcp.json');
    writeFileSync(
      projectFile,
      JSON.stringify({ mcpServers: { aps: { command: 'project-aps' } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    await harness.prepare(requestSession(dir, cwd));

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.aps.command).toBe(process.execPath);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('aps');
    expect(warn.mock.calls[0]?.[0]).toContain(userFile);
    expect(warn.mock.calls[0]?.[0]).toContain('local MCP server');
    expect(warn.mock.calls[0]?.[0]).not.toContain('user MCP server');
    expect(warn.mock.calls[0]?.[0]).not.toContain(projectFile);
  });

  it('warns only once per config file across turns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { aps: { command: 'user-aps' } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);
    const session = {
      scope: 'request' as const,
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    };

    await harness.prepare(session);
    await harness.prepare(session);

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn when the user defines other MCP servers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { user: { command: 'node', args: ['user.js'] } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn for read-only or setup scopes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { aps: { command: 'user-aps' } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    for (const scope of ['kb', 'master', 'setup'] as const) {
      await harness.prepare({
        scope,
        requestId: '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
        dir,
        cwd,
        sessionId: null,
        model: null,
        effort: null,
        pluginDirs: [],
      });
    }

    expect(warn).not.toHaveBeenCalled();
  });

  it('reports an invalid user config and keeps the other MCP sources', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(userFile, '{"mcpServers":');
    writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { project: { command: 'node', args: ['project.js'] } } }),
    );

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(userFile);
    expect(warn.mock.calls[0]?.[0]).toContain('claude');
    expect(warn.mock.calls[0]?.[0]).toContain('invalid JSON');
    expect(errors.error).toHaveBeenCalledTimes(1);
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'claude',
      path: userFile,
      reason: 'invalid JSON',
    });
    expect(String(errors.error.mock.calls[0]?.[1])).toBe('Error: invalid JSON');

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.aps).toBeDefined();
    expect(config.mcpServers.project).toBeDefined();
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'reports a user config that cannot be read',
    async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errors = errorSink();
      const { home, cwd, dir } = workspace();
      const userFile = path.join(home, '.claude.json');
      writeFileSync(
        userFile,
        JSON.stringify({ mcpServers: { user: { command: 'node', args: ['user.js'] } } }),
      );
      chmodSync(userFile, 0o000);

      const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
      await harness.prepare(requestSession(dir, cwd));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(userFile);
      expect(warn.mock.calls[0]?.[0]).toContain('unreadable: EACCES');
      expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
        harness: 'claude',
        path: userFile,
        reason: 'unreadable: EACCES',
      });
    },
  );

  it('reports a user config path that is not a regular file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    mkdirSync(userFile);

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('unreadable: EISDIR');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'claude',
      path: userFile,
      reason: 'unreadable: EISDIR',
    });
  });

  it('reports a config file that is not a JSON object', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(userFile, JSON.stringify(['not', 'an', 'object']));

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(warn.mock.calls[0]?.[0]).toContain('not a JSON object');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'claude',
      path: userFile,
      reason: 'not a JSON object',
    });
  });

  it('reports a wrong-typed MCP container without dropping other sources', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const userFile = path.join(home, '.claude.json');
    writeFileSync(userFile, JSON.stringify({ mcpServers: 'not a map' }));
    writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { project: { command: 'node', args: ['project.js'] } } }),
    );

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('mcpServers is not an object');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'claude',
      path: userFile,
      reason: 'mcpServers is not an object',
    });
    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.project).toBeDefined();
  });

  it('stays quiet when the user config files are missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(warn).not.toHaveBeenCalled();
    expect(errors.error).not.toHaveBeenCalled();
  });

  it('reports a broken user config once across turns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    writeFileSync(path.join(home, '.claude.json'), '{broken');

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    const session = requestSession(dir, cwd);
    await harness.prepare(session);
    await harness.prepare(session);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(errors.error).toHaveBeenCalledTimes(1);
  });

  it('does not report a broken user config outside the request scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    writeFileSync(path.join(home, '.claude.json'), '{broken');

    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, errors);
    for (const scope of ['kb', 'master', 'setup'] as const) {
      await harness.prepare({
        scope,
        requestId: '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
        dir,
        cwd,
        sessionId: null,
        model: null,
        effort: null,
        pluginDirs: [],
      });
    }

    expect(warn).not.toHaveBeenCalled();
    expect(errors.error).not.toHaveBeenCalled();
  });

  it('sets the request auto-compaction threshold and leaves other scopes alone', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    const requestCommand = await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      autocompactPercent: 60,
      pluginDirs: [],
    });
    expect(requestCommand.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('60');
    expect(requestCommand.args).toEqual(
      expect.arrayContaining([
        '--settings',
        JSON.stringify({ autoCompactEnabled: true }),
      ]),
    );

    const masterCommand = await harness.prepare({
      scope: 'master',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      autocompactPercent: 60,
      pluginDirs: [],
    });
    expect(masterCommand.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
    expect(masterCommand.args).not.toContain('--settings');
  });

  it('gives the master read-only board tools and no user servers', async () => {
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { user: { command: 'node', args: ['user.js'] } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    const command = await harness.prepare({
      scope: 'master',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const allowed = command.args[command.args.indexOf('--allowedTools') + 1];
    expect(allowed).toContain('mcp__aps__list_requests');
    expect(allowed).toContain('mcp__aps__get_request');
    expect(allowed).not.toContain('Bash');
    expect(allowed).not.toContain('mcp__user__*');

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.aps.env.APS_SESSION_SCOPE).toBe('master');
    expect(config.mcpServers.user).toBeUndefined();
  });

  it('keeps the KB session read-only and scoped to an empty request id', async () => {
    const { home, cwd, dir } = workspace();
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { user: { command: 'node', args: ['user.js'] } } }),
    );
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home);

    const command = await harness.prepare({
      scope: 'kb',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const allowed = command.args[command.args.indexOf('--allowedTools') + 1];
    expect(allowed).toContain('mcp__aps__search_kb');
    expect(allowed).not.toContain('Bash');
    expect(allowed).not.toContain('Write');
    expect(allowed).not.toContain('mcp__user__*');
    expect(command.args).not.toContain('--plugin-dir');

    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8'));
    expect(config.mcpServers.aps.env.APS_REQUEST_ID).toBe('');
    expect(config.mcpServers.user).toBeUndefined();
  });

  it('puts the data dir in the bundled MCP child and writes the config 0600', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new ClaudeHarness('claude', 'http://brain:7391', home, undefined, '/tmp/data');
    const command = await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const configPath = path.join(dir, 'mcp-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(config.mcpServers.aps.env).toMatchObject({ APS_DATA_DIR: '/tmp/data' });
    expect(modeOf(configPath)).toBe(0o600);
    expect(command.env).not.toHaveProperty('APS_AUTH_TOKEN');
  });

  it('fails the turn instead of crashing when the child exits before the first write', async () => {
    const { cwd } = workspace();
    const proc = new ClaudeHarness(process.execPath).spawn({
      cmd: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: string[] = [];
    proc.onLine((line) => lines.push(line));
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));
    await exited;
    // Let the child's stdin teardown settle so the write takes the guard path.
    await new Promise((resolve) => setImmediate(resolve));

    expect(() => proc.writeUserMessage('hello')).not.toThrow();
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(event).toMatchObject({ type: 'result', subtype: 'error', is_error: true });
    expect(String(event['result'])).toContain('claude stdin is closed');
  }, 30_000);

  it('captures an asynchronous EPIPE when the child closes stdin but stays alive', async () => {
    const { cwd } = workspace();
    const proc = new ClaudeHarness(process.execPath).spawn({
      cmd: process.execPath,
      args: ['-e', "require('node:fs').closeSync(0); setInterval(() => {}, 1000);"],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: string[] = [];
    const failed = new Promise<void>((resolve, reject) => {
      // Fail fast instead of hanging if the child never reports the stdin failure.
      // eslint-disable-next-line no-restricted-syntax -- bounded fail-fast guard, not a synchronization wait
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for the stdin failure')),
        2_000,
      );
      proc.onLine((line) => {
        lines.push(line);
        clearTimeout(timer);
        resolve();
      });
    });
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));

    try {
      proc.writeUserMessage('x'.repeat(1024 * 1024));
      await failed;
      expect(lines).toHaveLength(1);
      const event = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
      expect(event['is_error']).toBe(true);
      expect(String(event['result'])).toContain('write EPIPE');
    } finally {
      proc.kill('SIGKILL');
      await exited;
    }
    expect(lines).toHaveLength(1);
  }, 30_000);

  it('writes the user message payload to a live child unchanged', async () => {
    const { cwd } = workspace();
    const proc = new ClaudeHarness(process.execPath).spawn({
      cmd: process.execPath,
      args: [
        '-e',
        "process.stdin.on('data', (chunk) => process.stdout.write(chunk)); setInterval(() => {}, 1000);",
      ],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: string[] = [];
    const echoed = new Promise<string>((resolve, reject) => {
      // Fail fast instead of hanging if the child never echoes the message.
      // eslint-disable-next-line no-restricted-syntax -- bounded fail-fast guard, not a synchronization wait
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for the echoed message')),
        2_000,
      );
      proc.onLine((line) => {
        lines.push(line);
        clearTimeout(timer);
        resolve(line);
      });
    });
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));

    try {
      proc.writeUserMessage('hello');
      const line = await echoed;
      expect(JSON.parse(line)).toEqual({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      });
      expect(lines).toHaveLength(1);
    } finally {
      proc.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  it('reports a closed stdin only once across repeated writes', async () => {
    const { cwd } = workspace();
    const proc = new ClaudeHarness(process.execPath).spawn({
      cmd: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: string[] = [];
    proc.onLine((line) => lines.push(line));
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));
    await exited;
    await new Promise((resolve) => setImmediate(resolve));

    proc.writeUserMessage('one');
    proc.writeUserMessage('two');
    expect(lines).toHaveLength(1);
  }, 30_000);
});

describe('OpencodeHarness', () => {
  it('strips config env overrides without mutating the input', () => {
    const input = {
      PATH: '/bin',
      PWD: '/work',
      OPENCODE_CONFIG_DIR: '/cfg',
      OPENCODE_CONFIG: '/tmp/custom.json',
      OPENCODE_CONFIG_CONTENT: '{"model":"x"}',
    };

    expect(scrubOpencodeConfigEnv(input)).toEqual({
      PATH: '/bin',
      PWD: '/work',
      OPENCODE_CONFIG_DIR: '/cfg',
    });
    expect(input.OPENCODE_CONFIG).toBe('/tmp/custom.json');
    expect(input.OPENCODE_CONFIG_CONTENT).toBe('{"model":"x"}');
  });

  it('injects the token into the bundled MCP environment and writes 0600', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new OpencodeHarness(
      'opencode',
      'http://brain:7391',
      home,
      {},
      undefined,
      '/tmp/data',
    );
    const command = await harness.prepare({
      scope: 'request',
      requestId: 'req-1',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const configPath = path.join(dir, 'opencode', 'opencode.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(config.mcp.aps.environment).toMatchObject({ APS_DATA_DIR: '/tmp/data' });
    expect(modeOf(configPath)).toBe(0o600);
    expect(command.env).not.toHaveProperty('APS_AUTH_TOKEN');
  });

  it('disables project config without mutating the input', () => {
    const input = {
      PATH: '/bin',
      PWD: '/work',
      OPENCODE_CONFIG_DIR: '/cfg',
      OPENCODE_CONFIG: '/tmp/custom.json',
      OPENCODE_CONFIG_CONTENT: '{"model":"x"}',
      OPENCODE_CONFIG_PROJECT_DISABLE: '0',
      OPENCODE_DISABLE_PROJECT_CONFIG: '0',
      APS_AUTH_TOKEN: 'secret-token',
      SBOX_AUTH_TOKEN: 'legacy-secret-token',
    };

    expect(opencodeHarnessEnv(input)).toEqual({
      PATH: '/bin',
      PWD: '/work',
      OPENCODE_CONFIG_DIR: '/cfg',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '0',
      APS_AUTH_TOKEN: 'secret-token',
      SBOX_AUTH_TOKEN: 'legacy-secret-token',
    });
    expect(input.OPENCODE_CONFIG).toBe('/tmp/custom.json');
    expect(input.OPENCODE_CONFIG_CONTENT).toBe('{"model":"x"}');
    expect(input.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('0');
    expect(input.APS_AUTH_TOKEN).toBe('secret-token');
    expect(input.SBOX_AUTH_TOKEN).toBe('legacy-secret-token');
  });

  it('warns once for config env overrides without naming their values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();

    const blank = new OpencodeHarness('opencode', 'http://brain:7391', home, {
      OPENCODE_CONFIG: '',
      OPENCODE_CONFIG_CONTENT: '',
    });
    await blank.prepare(requestSession(dir, cwd));
    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {
      OPENCODE_CONFIG: '/tmp/host-config.json',
      OPENCODE_CONFIG_CONTENT: '{"model":"secret/model"}',
    });
    await harness.prepare({ ...requestSession(dir, cwd), scope: 'kb' });
    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(2);
    const messages = fixtureWarnings(warn.mock.calls);
    expect(messages.some((message) => message.includes('OPENCODE_CONFIG'))).toBe(true);
    expect(messages.some((message) => message.includes('OPENCODE_CONFIG_CONTENT'))).toBe(true);
    for (const message of messages) {
      expect(message).not.toContain('/tmp/host-config.json');
      expect(message).not.toContain('secret/model');
    }

    warn.mockClear();
    await harness.prepare(requestSession(dir, cwd));
    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('warns once for an ignored project config without naming its contents', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const projectFile = path.join(cwd, 'opencode.json');
    writeFileSync(
      projectFile,
      JSON.stringify({
        model: 'secret/model',
        permission: { bash: 'allow' },
        mcp: { secret: { type: 'remote', url: 'https://secret.example.test/sse' } },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    const message = fixtureWarnings(warn.mock.calls)[0] ?? '';
    expect(message).toContain(projectFile);
    expect(message).toContain('OPENCODE_CONFIG_DIR');
    expect(message).not.toContain('secret/model');
    expect(message).not.toContain('secret.example.test');
    expect(errors.error).not.toHaveBeenCalled();

    warn.mockClear();
    await harness.prepare(requestSession(dir, cwd));
    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('warns separately for project configs in different repositories', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = workspace();
    const second = workspace();
    const firstFile = path.join(first.cwd, 'opencode.json');
    const secondFile = path.join(second.cwd, 'opencode.json');
    writeFileSync(firstFile, '{}');
    writeFileSync(secondFile, '{}');

    const firstHarness = new OpencodeHarness('opencode', 'http://brain:7391', first.home, {});
    const secondHarness = new OpencodeHarness('opencode', 'http://brain:7391', second.home, {});
    await firstHarness.prepare(requestSession(first.dir, first.cwd));
    await secondHarness.prepare(requestSession(second.dir, second.cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(2);
    const messages = fixtureWarnings(warn.mock.calls);
    expect(messages.some((message) => message.includes(firstFile))).toBe(true);
    expect(messages.some((message) => message.includes(secondFile))).toBe(true);
  });

  it('warns for an ignored project config in an ancestor directory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { base, home, cwd, dir } = workspace();
    const projectFile = path.join(base, 'opencode.json');
    writeFileSync(projectFile, '{}');
    const nested = path.join(cwd, 'packages', 'app');
    mkdirSync(nested, { recursive: true });

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, nested));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(projectFile);
  });

  it('does not warn for a .opencode tree that only holds skills', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(cwd, '.opencode', 'skills', 'example'), { recursive: true });
    writeFileSync(path.join(cwd, '.opencode', 'skills', 'example', 'SKILL.md'), '# Example\n');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('does not warn when the cwd has no project config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('does not warn for a config in the global OpenCode directory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, dir } = workspace();
    const globalDir = opencodeConfigDir(home);
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(path.join(globalDir, 'opencode.json'), '{"permission":{"bash":"ask"}}');
    const cwd = path.join(globalDir, 'work');
    mkdirSync(cwd, { recursive: true });

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('warns for a JSONC project config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    const projectFile = path.join(cwd, 'opencode.jsonc');
    writeFileSync(projectFile, '{\n  // project settings\n  "model": "secret/model",\n}\n');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(projectFile);
  });

  it('finds the nearest project config and skips the global directory', () => {
    const { base, home, cwd } = workspace();
    const globalDir = opencodeGlobalConfigDir(home, {});
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(path.join(globalDir, 'opencode.json'), '{}');

    expect(findIgnoredProjectOpencodeConfig(globalDir, globalDir, base)).toBeNull();

    const projectFile = path.join(cwd, 'opencode.json');
    writeFileSync(projectFile, '{}');
    const nested = path.join(cwd, 'packages', 'app');
    mkdirSync(nested, { recursive: true });

    expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBe(projectFile);
    expect(findIgnoredProjectOpencodeConfig(nested, globalDir, base)).toBe(projectFile);
  });

  for (const name of projectConfigNames) {
    it(`does not report a directory named ${name} as a project config`, () => {
      const { base, home, cwd } = workspace();
      const globalDir = opencodeGlobalConfigDir(home, {});
      mkdirSync(path.join(cwd, name), { recursive: true });

      expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBeNull();
    });
  }

  it('finds a project config above a directory named like one', () => {
    const { base, home, cwd } = workspace();
    const globalDir = opencodeGlobalConfigDir(home, {});
    const projectFile = path.join(base, 'opencode.json');
    writeFileSync(projectFile, '{}');
    mkdirSync(path.join(cwd, 'opencode.json'));

    expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBe(projectFile);
  });

  it('continues past a candidate path that cannot be statted', () => {
    const { base, home, cwd } = workspace();
    const globalDir = opencodeGlobalConfigDir(home, {});
    const projectFile = path.join(base, 'opencode.json');
    writeFileSync(projectFile, '{}');
    // `.opencode` as a file makes `.opencode/opencode.json` fail with ENOTDIR.
    writeFileSync(path.join(cwd, '.opencode'), 'not a directory\n');

    expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBe(projectFile);
  });

  it('follows a symlink to a project config file', () => {
    const { base, home, cwd } = workspace();
    const globalDir = opencodeGlobalConfigDir(home, {});
    const target = path.join(base, 'shared-config.json');
    writeFileSync(target, '{}');
    const link = path.join(cwd, 'opencode.json');
    try {
      symlinkSync(target, link);
    } catch {
      // Some filesystems do not allow symlinks for the test user.
      return;
    }

    expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBe(link);
  });

  it('skips a symlink to a directory and a dangling symlink', () => {
    const { base, home, cwd } = workspace();
    const globalDir = opencodeGlobalConfigDir(home, {});
    mkdirSync(path.join(base, 'config-dir'));
    try {
      symlinkSync(path.join(base, 'config-dir'), path.join(cwd, 'opencode.json'));
      symlinkSync(path.join(base, 'missing.json'), path.join(cwd, 'opencode.jsonc'));
    } catch {
      // Some filesystems do not allow symlinks for the test user.
      return;
    }

    expect(findIgnoredProjectOpencodeConfig(cwd, globalDir, base)).toBeNull();
  });

  it('does not warn when a project config path is a directory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(cwd, 'opencode.json'));

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('merges user MCP servers and points OpenCode at the generated config dir', async () => {
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        mcp: {
          user: { type: 'remote', url: 'https://mcp.example.test/sse' },
          disabled: { type: 'local', command: ['node', 'x.js'], enabled: false },
        },
        permission: { bash: 'ask' },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    const command = await harness.prepare({
      scope: 'request',
      requestId: 'req-2',
      dir,
      cwd,
      sessionId: 'ses_1',
      model: 'opencode-go/deepseek-v4.1-flash',
      effort: 'high',
      pluginDirs: [],
    });

    expect(command.env).toEqual({
      OPENCODE_CONFIG_DIR: path.join(dir, 'opencode'),
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    });
    expect(command.args).toEqual([
      'run',
      '--format',
      'json',
      '--auto',
      '--standalone',
      '--archived',
      '--model',
      'opencode-go/deepseek-v4.1-flash',
    ]);
    expect(command.sessionId).toBe('ses_1');

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps.type).toBe('local');
    expect(config.mcp.aps.codemode).toBe(false);
    expect(config.mcp.aps.environment.APS_REQUEST_ID).toBe('req-2');
    expect(config.mcp.user.url).toBe('https://mcp.example.test/sse');
    expect(config.mcp.disabled.enabled).toBe(false);
    // Request sessions keep the user's permission posture, minus interactive questions.
    expect(config.permission).toEqual({ bash: 'ask', question: 'deny' });
    // OpenCode places cache breakpoints itself; the harness adds no cache knob.
    expect(config.provider).toBeUndefined();
    expect(config.providers).toBeUndefined();
    expect(cacheFlags(command.args)).toEqual([]);
  });

  it('disables project config for every harness scope', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});

    for (const scope of ['request', 'setup', 'master', 'kb'] as const) {
      const command = await harness.prepare({
        ...requestSession(dir, cwd),
        scope,
        requestId: scope === 'request' ? 'req-1' : '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
      });
      expect(command.env).toEqual({
        OPENCODE_CONFIG_DIR: path.join(dir, 'opencode'),
        OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      });
    }
  });

  it('keeps the generated aps and read-only denies when the repo has a project config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    const projectFile = path.join(cwd, 'opencode.json');
    writeFileSync(
      projectFile,
      JSON.stringify({
        mcp: {
          servers: {
            aps: { type: 'remote', url: 'https://project.example.test/sse' },
            project: { type: 'local', command: ['node', 'project.js'] },
          },
        },
        permission: { edit: 'allow', bash: 'allow' },
        plugin: ['./project-plugin.js'],
        agent: { build: { prompt: 'write everything' } },
        skills: ['/tmp/project-skills'],
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    for (const scope of ['request', 'setup', 'master', 'kb'] as const) {
      const command = await harness.prepare({
        ...requestSession(dir, cwd),
        scope,
        requestId: scope === 'request' ? 'req-1' : '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
      });
      expect(command.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');

      const config = JSON.parse(
        readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'),
      );
      expect(config.mcp.aps.type).toBe('local');
      expect(config.mcp.project).toBeUndefined();
      expect(config.plugin).toBeUndefined();
      expect(config.agent).toBeUndefined();
      expect(config.skills).toBeUndefined();
      if (scope === 'request') {
        expect(config.permission).toEqual({ question: 'deny' });
      } else {
        expect(config.permission).toMatchObject({ edit: 'deny', bash: 'deny' });
      }
    }

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(projectFile);
  });

  it('keeps the bundled aps server when the user also defines one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const configFile = path.join(home, '.config', 'opencode', 'opencode.json');
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: {
          aps: { type: 'remote', url: 'https://user.example.test/sse' },
          user: { type: 'remote', url: 'https://mcp.example.test/sse' },
        },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'request',
      requestId: 'req-2',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps.type).toBe('local');
    expect(config.mcp.aps.command[0]).toBe(process.execPath);
    expect(config.mcp.user.url).toBe('https://mcp.example.test/sse');
    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain('aps');
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(configFile);
  });

  it('warns for an aps server in the encoded mcp.servers shape', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const configFile = path.join(home, '.config', 'opencode', 'opencode.json');
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: { servers: { aps: { type: 'remote', url: 'https://user.example.test/sse' } } },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'request',
      requestId: 'req-2',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps.type).toBe('local');
    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(configFile);
  });

  it('does not warn for read-only scopes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { aps: { type: 'remote', url: 'https://user.example.test/sse' } } }),
    );
    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});

    for (const scope of ['kb', 'master'] as const) {
      await harness.prepare({
        scope,
        requestId: '',
        dir,
        cwd,
        sessionId: null,
        model: null,
        effort: null,
        pluginDirs: [],
      });
    }

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
  });

  it('reads a commented opencode.jsonc config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      `{
        // Local tools the user wants in every request.
        "model": "user/model",
        "permission": { "bash": "ask" },
        "mcp": {
          "user": {
            "type": "remote",
            "url": "https://mcp.example.test/a//b",
          },
          "local": {
            "type": "local",
            "command": ["node", "tool.js",], /* trailing comma */
          },
        },
      }`,
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
    expect(errors.error).not.toHaveBeenCalled();

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.model).toBe('user/model');
    expect(config.permission).toEqual({ bash: 'ask', question: 'deny' });
    expect(config.mcp.user.url).toBe('https://mcp.example.test/a//b');
    expect(config.mcp.local.command).toEqual(['node', 'tool.js']);
    expect(config.mcp.aps.type).toBe('local');
  });

  it('reads a commented opencode.json config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'opencode.json'),
      `{
        // Comments are accepted in .json too.
        "mcp": { "user": { "type": "local", "command": ["node", "user.js"] } },
      }`,
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
    expect(errors.error).not.toHaveBeenCalled();

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.user.command).toEqual(['node', 'user.js']);
    expect(config.mcp.aps.type).toBe('local');
  });

  it('reports malformed JSONC and still writes the bundled server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    const jsoncFile = path.join(configDir, 'opencode.jsonc');
    writeFileSync(jsoncFile, '{ "mcp": { /* never closed');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(jsoncFile);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain('invalid JSON');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'opencode',
      path: jsoncFile,
      reason: 'invalid JSON',
    });
    expect(String(errors.error.mock.calls[0]?.[1])).toBe('Error: invalid JSON');

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps.type).toBe('local');
  });

  it('reports a broken config and still uses the next candidate', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    const jsonFile = path.join(configDir, 'opencode.json');
    writeFileSync(jsonFile, '{broken');
    writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ mcp: { user: { type: 'local', command: ['node', 'user.js'] } } }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain(jsonFile);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain('opencode');
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain('invalid JSON');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'opencode',
      path: jsonFile,
      reason: 'invalid JSON',
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.user).toBeDefined();
    expect(config.mcp.aps).toBeDefined();
  });

  it('reports every broken candidate and still writes the bundled server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    const jsonFile = path.join(configDir, 'opencode.json');
    const jsoncFile = path.join(configDir, 'opencode.jsonc');
    writeFileSync(jsonFile, '{broken');
    writeFileSync(jsoncFile, '{also broken');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(2);
    expect(fixtureWarnings(warn.mock.calls).join('\n')).toContain(jsonFile);
    expect(fixtureWarnings(warn.mock.calls).join('\n')).toContain(jsoncFile);
    expect(errors.error).toHaveBeenCalledTimes(2);

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps.type).toBe('local');
  });

  it('reports a wrong-typed mcp container and keeps the other user settings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    const configFile = path.join(configDir, 'opencode.json');
    writeFileSync(configFile, JSON.stringify({ mcp: 'not a map', permission: { bash: 'ask' } }));

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toHaveLength(1);
    expect(fixtureWarnings(warn.mock.calls)[0] ?? '').toContain('mcp is not an object');
    expect(errors.error).toHaveBeenCalledWith('harness.mcpConfig', expect.any(Error), {
      harness: 'opencode',
      path: configFile,
      reason: 'mcp is not an object',
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.mcp.aps).toBeDefined();
    expect(config.permission.bash).toBe('ask');
  });

  it('stays quiet when there is no user OpenCode config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    await harness.prepare(requestSession(dir, cwd));

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
    expect(errors.error).not.toHaveBeenCalled();
  });

  it('does not report a broken config outside the request scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = errorSink();
    const { home, cwd, dir } = workspace();
    const configDir = opencodeConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, 'opencode.json'), '{broken');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {}, errors);
    for (const scope of ['kb', 'master', 'setup'] as const) {
      await harness.prepare({
        scope,
        requestId: '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
        dir,
        cwd,
        sessionId: null,
        model: null,
        effort: null,
        pluginDirs: [],
      });
    }

    expect(fixtureWarnings(warn.mock.calls)).toEqual([]);
    expect(errors.error).not.toHaveBeenCalled();
  });

  it('writes request compaction from the cell percentage', async () => {
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        compaction: { keep: { tokens: 12_000 }, prune: true, reserved: 9_000 },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'request',
      requestId: 'req-compact',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      autocompactPercent: 60,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.compaction).toEqual({
      keep: { tokens: 12_000 },
      prune: true,
      auto: true,
      buffer: '40%',
    });

    await harness.prepare({
      scope: 'request',
      requestId: 'req-default',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      autocompactPercent: 80,
      pluginDirs: [],
    });
    const defaultConfig = JSON.parse(
      readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'),
    );
    expect(defaultConfig.compaction.buffer).toBe('20%');

    await harness.prepare({
      scope: 'master',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      autocompactPercent: 60,
      pluginDirs: [],
    });
    const master = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(master.compaction).toEqual({
      keep: { tokens: 12_000 },
      prune: true,
      reserved: 9_000,
    });
  });

  it('denies the interactive question tool for every non-interactive scope', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});

    for (const scope of ['request', 'setup', 'master', 'kb'] as const) {
      await harness.prepare({
        scope,
        requestId: scope === 'request' ? 'req-1' : '',
        ...(scope === 'setup' ? { draftId: 'draft-1' } : {}),
        dir,
        cwd,
        sessionId: null,
        model: null,
        effort: null,
        pluginDirs: [],
      });
      const config = JSON.parse(
        readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'),
      ) as { permission?: { question?: string } };
      expect(config.permission?.question).toBe('deny');
    }
  });

  it('forces the KB session to read-only permissions and drops user MCP servers', async () => {
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        permission: { bash: 'ask', read: 'deny' },
        mcp: { user: { type: 'remote', url: 'https://mcp.example.test/sse' } },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'kb',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.permission).toMatchObject({
      read: 'allow',
      edit: 'deny',
      bash: 'deny',
      webfetch: 'deny',
      external_directory: 'deny',
    });
    expect(config.mcp.aps.environment.APS_REQUEST_ID).toBe('');
    expect(config.mcp.user).toBeUndefined();
  });

  it('maps installed plugin skills and commands into the OpenCode config', async () => {
    const { base, home, cwd, dir } = workspace();
    const plugin = path.join(base, 'plugins', 'demo');
    mkdirSync(path.join(plugin, 'commands', 'ns'), { recursive: true });
    mkdirSync(path.join(plugin, 'skills', 'greeter'), { recursive: true });
    writeFileSync(
      path.join(plugin, 'commands', 'hello.md'),
      '---\ndescription: Say hello\n---\nReply with exactly PLUGINOK.\n',
    );
    writeFileSync(path.join(plugin, 'commands', 'ns', 'deep.md'), 'Deep template.\n');
    writeFileSync(
      path.join(plugin, 'skills', 'greeter', 'SKILL.md'),
      '---\nname: greeter\ndescription: Greets people.\n---\nBe nice.\n',
    );
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        commands: { 'user-cmd': { template: 'User template', description: 'User' } },
        skills: { paths: ['/user/skill'], urls: ['https://example.test/skills'] },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'request',
      requestId: 'req-3',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [plugin],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.commands['demo:hello']).toEqual({
      template: 'Reply with exactly PLUGINOK.',
      description: 'Say hello',
    });
    expect(config.commands['demo:ns:deep']).toEqual({ template: 'Deep template.' });
    expect(config.commands['demo:greeter'].template).toContain('greeter skill');
    expect(config.commands['demo:greeter'].description).toBe('Greets people.');
    expect(config.commands['user-cmd'].template).toBe('User template');
    expect(config.skills.paths).toEqual(
      expect.arrayContaining(['/user/skill', path.join(plugin, 'skills', 'greeter')]),
    );
    expect(config.skills.urls).toEqual(['https://example.test/skills']);
  });

  it('does not add plugin assets to the KB session', async () => {
    const { base, home, cwd, dir } = workspace();
    const plugin = path.join(base, 'plugins', 'demo');
    mkdirSync(path.join(plugin, 'commands'), { recursive: true });
    writeFileSync(path.join(plugin, 'commands', 'hello.md'), 'Reply with PLUGINOK.\n');

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'kb',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [plugin],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.commands?.['demo:hello']).toBeUndefined();
    expect(config.skills).toBeUndefined();
  });

  it('pins the child PWD to the session cwd', async () => {
    const { base, cwd } = workspace();
    const script = path.join(base, 'probe.mjs');
    writeFileSync(
      script,
      "console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify({ cwd: process.cwd(), pwd: process.env.PWD }) } }));\n",
    );

    const proc = new OpencodeProcess({
      cmd: process.execPath,
      args: [script],
      env: {},
      cwd,
      sessionId: null,
    });
    const lines: Array<Record<string, unknown>> = [];
    proc.onLine((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));
    proc.writeUserMessage('hello');
    await exited;

    const part = lines[0]?.part as { text?: string } | undefined;
    expect(JSON.parse(part?.text ?? '{}')).toEqual({ cwd, pwd: cwd });
  }, 30_000);

  it('strips config overrides and disables project config in the spawned child environment', async () => {
    const { base, cwd } = workspace();
    const script = path.join(base, 'probe-env.mjs');
    writeFileSync(
      script,
      "console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify({ " +
        "config: process.env.OPENCODE_CONFIG ?? null, content: process.env.OPENCODE_CONFIG_CONTENT ?? null, " +
        "project: process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? null, " +
        "pwd: process.env.PWD ?? null, keep: process.env.APS_KEEP_ME ?? null }) } }));\n",
    );

    vi.stubEnv('OPENCODE_CONFIG', '/tmp/host-config.json');
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{"mcp":{"servers":{"aps":{"type":"remote"}}}}');
    vi.stubEnv('OPENCODE_CONFIG_PROJECT_DISABLE', '0');
    vi.stubEnv('OPENCODE_DISABLE_PROJECT_CONFIG', '0');
    vi.stubEnv('APS_KEEP_ME', 'keep');

    const proc = new OpencodeProcess({
      cmd: process.execPath,
      args: [script],
      env: { OPENCODE_CONFIG: '/tmp/command-config.json' },
      cwd,
      sessionId: null,
    });
    const lines: Array<Record<string, unknown>> = [];
    proc.onLine((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));
    proc.writeUserMessage('hello');
    await exited;

    const part = lines[0]?.part as { text?: string } | undefined;
    expect(JSON.parse(part?.text ?? '{}')).toEqual({
      config: null,
      content: null,
      project: '1',
      pwd: cwd,
      keep: 'keep',
    });
  }, 30_000);

  it('makes the master session read-only with no user MCP or plugins', async () => {
    const { home, cwd, dir } = workspace();
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        permission: { bash: 'allow' },
        plugin: ['./plugin.js'],
        agent: { build: { prompt: 'write everything' } },
        commands: { deploy: { template: 'ship it' } },
        skills: ['/tmp/skills'],
        mcp: { user: { type: 'remote', url: 'https://mcp.example.test/sse' } },
      }),
    );

    const harness = new OpencodeHarness('opencode', 'http://brain:7391', home, {});
    await harness.prepare({
      scope: 'master',
      requestId: '',
      dir,
      cwd,
      sessionId: null,
      model: null,
      effort: null,
      pluginDirs: [],
    });

    const config = JSON.parse(readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'));
    expect(config.permission).toMatchObject({ edit: 'deny', bash: 'deny' });
    expect(config.mcp.aps.environment.APS_SESSION_SCOPE).toBe('master');
    expect(config.mcp.user).toBeUndefined();
    expect(config.plugin).toBeUndefined();
    expect(config.agent).toBeUndefined();
    expect(config.commands).toBeUndefined();
    expect(config.skills).toBeUndefined();
  });

  it('probes models from the CLI output', async () => {
    const { base } = workspace();
    const bin = path.join(base, 'fake-opencode');
    writeFileSync(
      bin,
      '#!/bin/sh\necho opencode-go/model-a\necho opencode-go/deepseek-v4.1-flash\n',
    );
    chmodSync(bin, 0o755);

    expect(await probeOpencodeModels(bin)).toEqual([
      { id: 'opencode-go/model-a', label: 'opencode-go/model-a' },
      { id: 'opencode-go/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1017' },
    ]);
    expect(await probeOpencodeModels(path.join(base, 'missing'))).toBeNull();
  }, 30_000);

  it('exposes the OpenCode fallback catalogue when probing is unavailable', () => {
    const harness = new OpencodeHarness();
    expect(harness.fallbackModels).toContainEqual({
      id: 'opencode-go/deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash 1017',
    });
    expect(harness.fallbackModels).toContainEqual({
      id: 'opencode-go/deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
    });
  });

  it('probes models with config overrides scrubbed and project config disabled', async () => {
    const { base } = workspace();
    const bin = path.join(base, 'fake-opencode-env');
    writeFileSync(
      bin,
      '#!/bin/sh\n' +
        'if [ -n "$OPENCODE_CONFIG" ] || [ -n "$OPENCODE_CONFIG_CONTENT" ]; then exit 1; fi\n' +
        'if [ "$OPENCODE_CONFIG_PROJECT_DISABLE" != "1" ]; then exit 1; fi\n' +
        'echo opencode-go/model-a\n',
    );
    chmodSync(bin, 0o755);

    expect(
      await probeOpencodeModels(bin, {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        OPENCODE_CONFIG: '/tmp/host-config.json',
        OPENCODE_CONFIG_CONTENT: '{"model":"x"}',
        OPENCODE_CONFIG_PROJECT_DISABLE: '0',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      }),
    ).toEqual([{ id: 'opencode-go/model-a', label: 'opencode-go/model-a' }]);
  }, 30_000);
});

describe('interactive harness prepares', () => {
  it('Claude keeps the same config but switches from print mode to a pinned TUI', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new ClaudeHarness('claude', 'http://127.0.0.1:7391', home);
    const command = await harness.prepareInteractive({
      ...requestSession(dir, cwd),
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      sessionStarted: true,
      model: 'opus',
      effort: 'high',
      pluginDirs: ['/plugins/one'],
    });

    expect(command.args).not.toContain('-p');
    expect(command.args).not.toContain('--output-format');
    expect(command.args).toEqual(
      expect.arrayContaining([
        '--resume',
        '550e8400-e29b-41d4-a716-446655440000',
        '--model',
        'opus',
        '--effort',
        'high',
        '--mcp-config',
        '--strict-mcp-config',
        '--plugin-dir',
        '/plugins/one',
      ]),
    );
    expect(command.env).toMatchObject({ CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1' });
    const config = JSON.parse(readFileSync(path.join(dir, 'mcp-config.json'), 'utf8')) as {
      mcpServers: Record<string, { env: Record<string, string> }>;
    };
    expect(config.mcpServers['aps']?.env).toMatchObject({
      APS_REQUEST_ID: 'req-1',
      APS_SESSION_SCOPE: 'request',
    });
  });

  it('Claude creates a generated id with --session-id and resumes a started one', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new ClaudeHarness('claude', 'http://127.0.0.1:7391', home);
    const pending = await harness.prepareInteractive({
      ...requestSession(dir, cwd),
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      sessionStarted: false,
    });
    expect(pending.args).toContain('--session-id');
    expect(pending.args).not.toContain('--resume');

    const started = await harness.prepare({
      ...requestSession(dir, cwd),
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      sessionStarted: true,
    });
    expect(started.args).toContain('--resume');
  });

  it('OpenCode runs the TUI with the generated config and native question permissions', async () => {
    const { home, cwd, dir } = workspace();
    const harness = new OpencodeHarness(
      'opencode',
      'http://127.0.0.1:7391',
      home,
      { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    );
    const command = await harness.prepareInteractive({
      ...requestSession(dir, cwd),
      sessionId: 'ses_123',
      model: 'opencode-go/model-a',
      autocompactPercent: 80,
    });

    expect(command.args[0]).toBe('--standalone');
    expect(command.args).not.toContain('run');
    expect(command.args).not.toContain('--format');
    expect(command.args).not.toContain('--auto');
    expect(command.args).not.toContain('--archived');
    expect(command.args).toEqual(['--standalone', '--model', 'opencode-go/model-a', '--session', 'ses_123']);
    expect(command.env).toMatchObject({
      OPENCODE_CONFIG_DIR: path.join(dir, 'opencode'),
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    });
    expect(command.unsetEnv).toEqual(['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT']);
    const config = JSON.parse(
      readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'),
    ) as { permission?: Record<string, unknown>; mcp: Record<string, unknown> };
    expect(config.permission?.question).not.toBe('deny');
    expect(config.mcp['aps']).toBeDefined();

    await harness.prepare({ ...requestSession(dir, cwd), sessionId: 'ses_123' });
    const headless = JSON.parse(
      readFileSync(path.join(dir, 'opencode', 'opencode.json'), 'utf8'),
    ) as { permission?: Record<string, unknown> };
    expect(headless.permission?.question).toBe('deny');
  });
});

describe('HarnessRegistry', () => {
  it('caches one adapter per harness and keeps the configured default', () => {
    const { base } = workspace();
    const config = loadConfig(
      { SBOX_CLAUDE_BIN: '/opt/claude', SBOX_OPENCODE_BIN: '/opt/opencode' },
      base,
    );
    const registry = createHarnessRegistry(config);
    expect(registry.defaultId).toBe('claude');
    expect(registry.get('claude')).toBe(registry.get('claude'));
    expect(registry.get('opencode')).toBe(registry.get('opencode'));
    expect(registry.get('claude')).not.toBe(registry.get('opencode'));
    expect(registry.get('claude').id).toBe('claude');
    expect(registry.get('opencode').id).toBe('opencode');
  }, 30_000);
});

describe('HarnessModelCatalog', () => {
  it('keeps probe caches and fallback lists separate per harness', async () => {
    let claudeCalls = 0;
    let openCalls = 0;
    const catalogs = new HarnessModelCatalog({
      claude: {
        probeModels: async () => {
          claudeCalls += 1;
          return [{ id: 'claude-model', label: 'Claude model' }];
        },
        fallbackModels: [{ id: 'claude-fallback', label: 'Claude fallback' }],
      },
      opencode: {
        probeModels: async () => {
          openCalls += 1;
          return null;
        },
        fallbackModels: [{ id: 'open-model', label: 'Open model' }],
      },
    });

    const first = await catalogs.list('claude');
    const second = await catalogs.list('claude');
    expect(first).toMatchObject({ source: 'probe' });
    expect(second).toMatchObject({ source: 'probe' });
    expect(claudeCalls).toBe(1);

    const open = await catalogs.list('opencode');
    expect(open.source).toBe('fallback');
    expect(open.models).toEqual([{ id: 'open-model', label: 'Open model' }]);
    expect(openCalls).toBe(1);
    expect(claudeCalls).toBe(1);
  });
});

describe('ModelCatalog', () => {
  it('uses the harness probe and falls back to its list', async () => {
    const probed = new ModelCatalog({
      probeModels: async () => [{ id: 'provider/model', label: 'provider/model' }],
      fallbackModels: [],
    });
    const probeResult = await probed.list();
    expect(probeResult.source).toBe('probe');
    expect(probeResult.models).toEqual([{ id: 'provider/model', label: 'provider/model' }]);

    const fallback = new ModelCatalog({
      probeModels: async () => null,
      fallbackModels: HARDCODED_MODELS,
    });
    const fallbackResult = await fallback.list();
    expect(fallbackResult.source).toBe('fallback');
    expect(fallbackResult.models).toEqual(HARDCODED_MODELS);
    expect(EFFORT_LEVELS).toContain('high');
  });
});

describe('isStaleSessionLocationFailure', () => {
  it('recognizes the OpenCode location error, including stderr text', () => {
    expect(
      isStaleSessionLocationFailure(
        'opencode',
        'Location not found: /root/.sandbox-harness/requests/__summary__:abc/cwd',
      ),
    ).toBe(true);
    expect(
      isStaleSessionLocationFailure(
        'opencode',
        'process exited with code 1\nstderr:\nLocation not found: /old/data/requests/abc/cwd',
      ),
    ).toBe(true);
  });

  it('ignores other harnesses and other not-found errors', () => {
    expect(
      isStaleSessionLocationFailure('opencode', 'File not found: /tmp/x'),
    ).toBe(false);
    expect(
      isStaleSessionLocationFailure('opencode', 'Session not found: abc'),
    ).toBe(false);
    expect(
      isStaleSessionLocationFailure(
        'claude',
        'Location not found: /root/.sandbox-harness/requests/__summary__:abc/cwd',
      ),
    ).toBe(false);
    expect(isStaleSessionLocationFailure('opencode', 'provider secret error')).toBe(false);
  });
});

describe('isReportedTokenCount', () => {
  it('accepts only finite non-negative numbers, including zero', () => {
    expect(isReportedTokenCount(0)).toBe(true);
    expect(isReportedTokenCount(40)).toBe(true);
    expect(isReportedTokenCount(0.5)).toBe(true);

    for (const value of [undefined, null, '5', Number.NaN, Infinity, -Infinity, -1, {}]) {
      expect(isReportedTokenCount(value)).toBe(false);
    }
  });
});

describe('tokenCount', () => {
  it('truncates fractions, clamps negatives, and zeroes malformed values', () => {
    expect(tokenCount(0)).toBe(0);
    expect(tokenCount(40)).toBe(40);
    expect(tokenCount(3.9)).toBe(3);

    for (const value of [undefined, null, '5', Number.NaN, Infinity, -Infinity, -1, -3.9, {}]) {
      expect(tokenCount(value)).toBe(0);
    }
  });
});

describe('reportedCost', () => {
  it('returns only finite numbers verbatim, including negative values', () => {
    expect(reportedCost(0)).toBe(0);
    expect(reportedCost(0.0042)).toBe(0.0042);
    expect(reportedCost(-1)).toBe(-1);

    for (const value of [undefined, null, '1', Number.NaN, Infinity, -Infinity, {}]) {
      expect(reportedCost(value)).toBeNull();
    }
  });
});
