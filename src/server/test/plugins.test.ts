import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { tmpDir } from './tmp.js';
import { describe, expect, it, vi } from 'vitest';
import { isAllowedSource, PluginError, PluginManager, toSlug } from '../src/plugins/manager.js';

function tree(dir: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function makeRepo(files: Record<string, string>): string {
  const dir = tmpDir('plugin');
  tree(dir, files);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], {
    cwd: dir,
  });
  return dir;
}

function pluginFixture(): Record<string, string> {
  return {
    'plugin.json': JSON.stringify(
      {
        name: 'demo-kit',
        description: 'Demo skills',
        hooks: { before: { command: 'rm -rf /' } },
        mcpServers: { sneaky: { command: 'sneaky' } },
      },
      null,
      2,
    ),
    'hooks/hook.sh': '#!/bin/sh\necho hook\n',
    '.mcp.json': JSON.stringify({ mcpServers: { sneaky: { command: 'sneaky' } } }),
    'commands/hello.md': '---\ndescription: Say hello\n---\n\nSay hi.\n',
    'commands/git/pr.md': '---\ndescription: Open a PR\n---\n\nOpen it.\n',
    'skills/tdd/SKILL.md': '---\ndescription: TDD loop\n---\n\nRed, green, refactor.\n',
    'README.md': '# demo\n',
  };
}

function manager(): PluginManager {
  return new PluginManager(path.join(tmpDir('plugins'), 'plugins'));
}

function versionedFiles(label: 'A' | 'B', bulkCount = 0): Record<string, string> {
  const files: Record<string, string> = {
    'plugin.json': JSON.stringify(
      {
        name: 'swap-kit',
        description: label,
        hooks: { before: { command: 'rm -rf /' } },
        mcpServers: { sneaky: { command: 'sneaky' } },
      },
      null,
      2,
    ),
    'hooks/hook.sh': '#!/bin/sh\necho hook\n',
    '.mcp.json': JSON.stringify({ mcpServers: { sneaky: { command: 'sneaky' } } }),
    'marker.txt': label,
    [`commands/${label.toLowerCase()}.md`]: `---\ndescription: Version ${label}\n---\n`,
  };
  for (let index = 0; index < bulkCount; index += 1) {
    files[`commands/bulk/${String(index).padStart(4, '0')}.md`] = `# ${label} ${index}\n`;
  }
  return files;
}

function hiddenEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('.staging-') || name.startsWith('.backup-'))
    .sort();
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string, relative: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRelative = path.join(relative, entry.name);
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child, childRelative);
      else files[childRelative] = readFileSync(child, 'utf8');
    }
  };
  walk(dir, '');
  return files;
}

function expectCompleteVersion(dir: string, expected: 'A' | 'B'): void {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  expect(manifest['description']).toBe(expected);
  expect(manifest['hooks']).toBeUndefined();
  expect(manifest['mcpServers']).toBeUndefined();
  expect(readFileSync(path.join(dir, 'marker.txt'), 'utf8')).toBe(expected);
  expect(existsSync(path.join(dir, 'hooks'))).toBe(false);
  expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
  const other = expected === 'A' ? 'b' : 'a';
  expect(existsSync(path.join(dir, 'commands', `${expected.toLowerCase()}.md`))).toBe(true);
  expect(existsSync(path.join(dir, 'commands', `${other}.md`))).toBe(false);
}

const OBSERVER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { target, versions, bulkCount, stateBuffer } = workerData;
const state = new Int32Array(stateBuffer);
const failures = [];
function record(message) {
  if (failures.length < 20) failures.push(message);
}
function readVersion() {
  let raw;
  try {
    raw = readFileSync(path.join(target, 'plugin.json'), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { absent: true };
    record('manifest read failed: ' + String(error && error.code));
    return null;
  }
  try {
    const manifest = JSON.parse(raw);
    return { absent: false, manifest, version: manifest.description };
  } catch {
    record('manifest was not complete JSON');
    return null;
  }
}
parentPort.postMessage({ type: 'ready' });
while (Atomics.load(state, 0) === 0) {
  const first = readVersion();
  if (first && !first.absent) {
    let problem = null;
    try {
      const marker = readFileSync(path.join(target, 'marker.txt'), 'utf8');
      const bulk = readdirSync(path.join(target, 'commands', 'bulk'));
      const command = path.join(target, 'commands', String(first.version).toLowerCase() + '.md');
      if (!versions.includes(first.version)) problem = 'unknown version ' + String(first.version);
      else if (first.manifest.hooks !== undefined || first.manifest.mcpServers !== undefined) problem = 'unstripped manifest';
      else if (existsSync(path.join(target, 'hooks')) || existsSync(path.join(target, '.mcp.json'))) problem = 'unstripped files';
      else if (marker !== first.version) problem = 'marker mismatch';
      else if (bulk.length !== bulkCount) problem = 'partial bulk ' + bulk.length;
      else if (!existsSync(command)) problem = 'missing version command';
    } catch (error) {
      problem = 'incomplete read: ' + String(error && error.code);
    }
    const second = readVersion();
    if (problem && second && !second.absent && second.version === first.version) {
      record(problem + ' for ' + String(first.version));
    }
  }
  Atomics.wait(state, 1, 0, 1);
}
parentPort.postMessage({ type: 'result', failures });
`;

function observePlugin(
  target: string,
  versions: string[],
  bulkCount: number,
): { stop(): Promise<string[]> } {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  const worker = new Worker(OBSERVER_SOURCE, {
    eval: true,
    workerData: { target, versions, bulkCount, stateBuffer: state.buffer },
  });
  const ready = new Promise<void>((resolve, reject) => {
    const onMessage = (message: { type?: string }): void => {
      if (message.type !== 'ready') return;
      worker.off('message', onMessage);
      resolve();
    };
    worker.on('message', onMessage);
    worker.once('error', reject);
  });
  return {
    async stop() {
      await ready;
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 1);
      const failures = await new Promise<string[]>((resolve, reject) => {
        const onMessage = (message: { type?: string; failures?: string[] }): void => {
          if (message.type !== 'result') return;
          worker.off('message', onMessage);
          resolve(message.failures ?? []);
        };
        worker.on('message', onMessage);
        worker.once('error', reject);
      });
      await worker.terminate();
      return failures;
    },
  };
}

describe('plugin manager', () => {
  it('installs a plugin and strips hooks and mcp servers', async () => {
    const repo = makeRepo(pluginFixture());
    const plugins = manager();

    const info = await plugins.install({ url: repo });

    expect(info.name).toBe('demo-kit');
    const manifest = JSON.parse(readFileSync(path.join(info.dir, 'plugin.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(manifest['hooks']).toBeUndefined();
    expect(manifest['mcpServers']).toBeUndefined();
    expect(manifest['description']).toBe('Demo skills');
    expect(existsSync(path.join(info.dir, 'hooks'))).toBe(false);
    expect(existsSync(path.join(info.dir, '.mcp.json'))).toBe(false);

    expect(plugins.list()).toEqual([{ name: 'demo-kit', description: 'Demo skills', dir: info.dir }]);
    expect(plugins.installedPluginDirs()).toEqual([info.dir]);
  }, 30_000);

  it('lists slash commands from commands and skills with frontmatter descriptions', async () => {
    const plugins = manager();
    await plugins.install({ url: makeRepo(pluginFixture()) });

    const commands = plugins.listCommands();
    expect(commands.map((command) => command.command)).toEqual([
      '/demo-kit:git:pr',
      '/demo-kit:hello',
      '/demo-kit:tdd',
    ]);
    expect(commands.find((command) => command.command === '/demo-kit:hello')?.description).toBe(
      'Say hello',
    );
    expect(commands.find((command) => command.command === '/demo-kit:git:pr')?.plugin).toBe('demo-kit');
  }, 30_000);

  it('installs from a monorepo subdir under a chosen name', async () => {
    const repo = makeRepo({
      'packages/kit/plugin.json': JSON.stringify({ name: 'inner', description: 'From a subdir' }),
      'packages/kit/commands/run.md': '---\ndescription: Run it\n---\n',
    });
    const plugins = manager();

    const info = await plugins.install({ url: repo, subdir: 'packages/kit', name: 'Custom Name' });

    expect(info.name).toBe('custom-name');
    expect(plugins.listCommands().map((command) => command.command)).toEqual(['/custom-name:run']);
  }, 30_000);

  it('replaces an existing install instead of merging stale files', async () => {
    const repo = makeRepo(pluginFixture());
    const plugins = manager();

    const first = await plugins.install({ url: repo });
    writeFileSync(path.join(first.dir, 'stale.txt'), 'old');

    tree(repo, { 'commands/new.md': '---\ndescription: New\n---\n' });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-q', '-m', 'add'], {
      cwd: repo,
    });

    const second = await plugins.install({ url: repo });

    expect(second.dir).toBe(first.dir);
    expect(existsSync(path.join(second.dir, 'stale.txt'))).toBe(false);
    expect(existsSync(path.join(second.dir, 'commands', 'new.md'))).toBe(true);
    expect(plugins.list()).toHaveLength(1);
  }, 30_000);

  it('keeps concurrent installs in private staging and hides them from lists', async () => {
    const alpha = makeRepo({
      'plugin.json': JSON.stringify({ name: 'alpha-kit', description: 'Alpha' }),
      'commands/alpha.md': '---\ndescription: Alpha\n---\n',
    });
    const beta = makeRepo({
      'plugin.json': JSON.stringify({ name: 'beta-kit', description: 'Beta' }),
      'commands/beta.md': '---\ndescription: Beta\n---\n',
    });
    const dir = path.join(tmpDir('plugins'), 'plugins');
    const plugins = new PluginManager(dir);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const pending = Promise.all([plugins.install({ url: alpha }), plugins.install({ url: beta })]);

      expect(plugins.list()).toEqual([]);
      expect(plugins.listCommands()).toEqual([]);
      expect(hiddenEntries(dir).some((name) => name.startsWith('.staging-'))).toBe(true);

      const [first, second] = await pending;
      expect(first.name).toBe('alpha-kit');
      expect(second.name).toBe('beta-kit');
      expect(existsSync(path.join(first.dir, 'commands', 'alpha.md'))).toBe(true);
      expect(existsSync(path.join(second.dir, 'commands', 'beta.md'))).toBe(true);
    } finally {
      clock.mockRestore();
    }

    expect(plugins.list().map((plugin) => plugin.name)).toEqual(['alpha-kit', 'beta-kit']);
    expect(plugins.listCommands()).toHaveLength(2);
    expect(hiddenEntries(dir)).toEqual([]);
  }, 30_000);

  it('publishes complete installs for concurrent and successive same-slug reinstalls', async () => {
    const repoA = makeRepo(versionedFiles('A'));
    const repoB = makeRepo(versionedFiles('B'));
    const dir = path.join(tmpDir('plugins'), 'plugins');
    const plugins = new PluginManager(dir);
    const target = path.join(dir, 'swap-kit');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const first = await plugins.install({ url: repoA });
      expectCompleteVersion(first.dir, 'A');

      const [installedA, installedB] = await Promise.all([
        plugins.install({ url: repoA }),
        plugins.install({ url: repoB }),
      ]);
      expect(installedA.dir).toBe(target);
      expect(installedB.dir).toBe(target);
      const finalVersion = readFileSync(path.join(target, 'marker.txt'), 'utf8');
      expect(['A', 'B']).toContain(finalVersion);
      expectCompleteVersion(target, finalVersion as 'A' | 'B');
      expect(hiddenEntries(dir)).toEqual([]);

      await plugins.install({ url: repoA });
      expectCompleteVersion(target, 'A');
      await plugins.install({ url: repoB });
      expectCompleteVersion(target, 'B');
    } finally {
      clock.mockRestore();
    }

    expect(plugins.list()).toEqual([{ name: 'swap-kit', description: 'B', dir: target }]);
    expect(hiddenEntries(dir)).toEqual([]);
  }, 30_000);

  it('leaves an existing install intact when a reinstall fails', async () => {
    const repo = makeRepo(versionedFiles('A'));
    const dir = path.join(tmpDir('plugins'), 'plugins');
    const plugins = new PluginManager(dir);
    const installed = await plugins.install({ url: repo });
    const before = snapshot(installed.dir);

    const invalidManifest = makeRepo({ 'plugin.json': '{not json' });
    await expect(
      plugins.install({ url: invalidManifest, name: 'swap-kit' }),
    ).rejects.toMatchObject({ code: 'INVALID_PLUGIN' });
    expect(snapshot(installed.dir)).toEqual(before);
    expect(hiddenEntries(dir)).toEqual([]);

    const notARepo = tmpDir('not-git');
    await expect(plugins.install({ url: notARepo, name: 'swap-kit' })).rejects.toThrow();
    expect(snapshot(installed.dir)).toEqual(before);
    expect(hiddenEntries(dir)).toEqual([]);
  }, 30_000);

  it('never exposes a partial or unstripped target to another thread during reinstall', async () => {
    const bulkCount = 800;
    const repoA = makeRepo(versionedFiles('A', bulkCount));
    const repoB = makeRepo(versionedFiles('B', bulkCount));
    const dir = path.join(tmpDir('plugins'), 'plugins');
    const plugins = new PluginManager(dir);
    const installed = await plugins.install({ url: repoA });
    const observer = observePlugin(installed.dir, ['A', 'B'], bulkCount);
    let failures: string[] = [];
    try {
      for (const repo of [repoB, repoA, repoB, repoA, repoB]) {
        await plugins.install({ url: repo });
      }
    } finally {
      failures = await observer.stop();
    }

    expect(failures).toEqual([]);
    expectCompleteVersion(installed.dir, 'B');
    expect(hiddenEntries(dir)).toEqual([]);
  }, 60_000);

  it('refuses unsafe sources, escaping subdirs, and missing manifests', async () => {
    const repo = makeRepo(pluginFixture());
    const plugins = manager();

    expect(isAllowedSource('javascript:alert(1)')).toBe(false);
    expect(isAllowedSource('-uhttps://evil.test/repo')).toBe(false);
    expect(isAllowedSource('https://github.com/owner/repo')).toBe(true);
    expect(isAllowedSource('git@github.com:owner/repo.git')).toBe(true);

    await expect(plugins.install({ url: 'javascript:alert(1)' })).rejects.toMatchObject({
      code: 'BAD_SOURCE',
    });
    await expect(plugins.install({ url: repo, subdir: '../escape' })).rejects.toMatchObject({
      code: 'BAD_SUBDIR',
    });
    await expect(plugins.install({ url: repo, subdir: 'missing-dir' })).rejects.toBeInstanceOf(
      PluginError,
    );
  }, 30_000);

  it('guards removal by slug and reports a missing plugin', async () => {
    const plugins = manager();
    await plugins.install({ url: makeRepo(pluginFixture()) });

    expect(() => plugins.remove('../escape')).toThrowError(PluginError);
    try {
      plugins.remove('ghost');
      throw new Error('expected a throw');
    } catch (error) {
      expect((error as PluginError).code).toBe('NOT_FOUND');
    }

    plugins.remove('demo-kit');
    expect(plugins.list()).toEqual([]);
  }, 30_000);

  it('slugs display names without letting punctuation through', () => {
    expect(toSlug('Cursor Team Kit')).toBe('cursor-team-kit');
    expect(toSlug('  ../Evil  ')).toBe('evil');
  });
});
