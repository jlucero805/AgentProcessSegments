import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTargetRepoResolver,
  discoverCurrentCheckout,
  normalizeRemoteIdentity,
  parseRepoMap,
  type TargetRepoGitRunner,
} from '../src/target-repo.js';

const GITHUB = 'github.com/jlucero805/agentprocesssegments';
const SLUG = 'jlucero805/AgentProcessSegments';
const URL = 'https://github.com/jlucero805/AgentProcessSegments';

function existing(...targets: string[]): (target: string) => boolean {
  const set = new Set(targets);
  return (target) => set.has(target);
}

describe('target repo identity', () => {
  it('normalizes every supported GitHub spelling to one identity', () => {
    for (const value of [
      'https://github.com/jlucero805/AgentProcessSegments',
      'http://github.com/jlucero805/AgentProcessSegments/',
      'https://user:token@github.com/jlucero805/AgentProcessSegments.git',
      'ssh://git@github.com/jlucero805/AgentProcessSegments.git',
      'git@github.com:jlucero805/AgentProcessSegments.git',
      'jlucero805/AgentProcessSegments',
      'jlucero805/AgentProcessSegments.git',
    ]) {
      expect(normalizeRemoteIdentity(value)).toBe(GITHUB);
    }
  });

  it('keeps generic host paths and rejects local paths and non-object values', () => {
    expect(normalizeRemoteIdentity('https://gitlab.com/Group/Repo.git')).toBe(
      'gitlab.com/Group/Repo',
    );
    expect(normalizeRemoteIdentity('/srv/checkout')).toBeNull();
    expect(normalizeRemoteIdentity('./owner/repo')).toBeNull();
    expect(normalizeRemoteIdentity('owner/repo/extra')).toBeNull();
    expect(normalizeRemoteIdentity('not a url')).toBeNull();
  });
});

describe('APS_REPO_MAP parsing', () => {
  it('accepts an empty map and normalizes key spellings', () => {
    expect(parseRepoMap(undefined).size).toBe(0);
    expect(parseRepoMap('  ').size).toBe(0);
    const map = parseRepoMap(
      JSON.stringify({
        'https://github.com/jlucero805/AgentProcessSegments.git':
          '/srv/agent-process-segments',
        'jlucero805/AgentProcessSegments/': '/srv/agent-process-segments',
      }),
    );
    expect(map.size).toBe(1);
    expect(map.get(GITHUB)).toBe('/srv/agent-process-segments');
  });

  it('rejects malformed, non-object, invalid-key, relative, and conflicting entries', () => {
    expect(() => parseRepoMap('{')).toThrow(/invalid APS_REPO_MAP/);
    expect(() => parseRepoMap('[]')).toThrow(/invalid APS_REPO_MAP/);
    expect(() => parseRepoMap('null')).toThrow(/invalid APS_REPO_MAP/);
    expect(() => parseRepoMap(JSON.stringify({ '/srv/repo': '/srv/repo' }))).toThrow(
      /invalid APS_REPO_MAP key/,
    );
    expect(() => parseRepoMap(JSON.stringify({ jlucero805: '' }))).toThrow(/invalid APS_REPO_MAP key/);
    expect(() => parseRepoMap(JSON.stringify({ [SLUG]: 'relative/checkout' }))).toThrow(
      /not an absolute checkout path/,
    );
    expect(() =>
      parseRepoMap(
        JSON.stringify({
          [SLUG]: '/srv/one',
          'https://github.com/jlucero805/AgentProcessSegments.git': '/srv/two',
        }),
      ),
    ).toThrow(/conflicting APS_REPO_MAP/);
  });
});

describe('target repo resolution', () => {
  it('returns none for NULL and blank values', async () => {
    const resolver = createTargetRepoResolver();
    expect(await resolver.resolve(null)).toEqual({ kind: 'none' });
    expect(await resolver.resolve('   ')).toEqual({ kind: 'none' });
  });

  it('keeps an existing local path ahead of remote parsing', async () => {
    const resolver = createTargetRepoResolver({ exists: existing('owner/repo') });
    await expect(resolver.resolve('owner/repo')).resolves.toEqual({
      kind: 'resolved',
      target: 'owner/repo',
      path: 'owner/repo',
      source: 'local-path',
    });
  });

  it('keeps missing explicit and plain local paths as missing local paths', async () => {
    const resolver = createTargetRepoResolver({ exists: () => false });
    for (const target of ['/srv/missing', './missing', '../missing', 'plain-missing']) {
      const result = await resolver.resolve(target);
      expect(result).toMatchObject({ kind: 'unresolved', reason: 'missing-local-path' });
      expect(result.kind === 'unresolved' ? result.message : '').toContain('does not exist');
    }
  });

  it('uses an explicit mapping before current checkout and normalizes aliases', async () => {
    const mapped = path.join(path.sep, 'mapped');
    const current = path.join(path.sep, 'current');
    const git: TargetRepoGitRunner = async (cwd, args) => {
      if (args[0] === 'rev-parse' && args.includes('--is-inside-work-tree')) return 'true';
      if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return mapped;
      throw new Error(`unexpected git ${cwd} ${args.join(' ')}`);
    };
    const resolver = createTargetRepoResolver({
      map: parseRepoMap(JSON.stringify({ [SLUG]: mapped })),
      currentCheckout: { root: current, origin: 'git@github.com:jlucero805/AgentProcessSegments.git' },
      exists: existing(mapped, current),
      git,
    });

    await expect(resolver.resolve('https://github.com/jlucero805/AgentProcessSegments.git')).resolves.toEqual({
      kind: 'resolved',
      target: 'https://github.com/jlucero805/AgentProcessSegments.git',
      path: mapped,
      source: 'mapping',
    });
  });

  it('does not fall through when an explicit mapping is missing or not a repository', async () => {
    const mapped = path.join(path.sep, 'missing');
    const current = path.join(path.sep, 'current');
    const resolver = createTargetRepoResolver({
      map: parseRepoMap(JSON.stringify({ [SLUG]: mapped })),
      currentCheckout: { root: current, origin: URL },
      exists: existing(current),
    });
    const missing = await resolver.resolve('jlucero805/AgentProcessSegments');
    expect(missing).toMatchObject({ kind: 'unresolved', reason: 'mapped-path-missing' });

    const notRepo = createTargetRepoResolver({
      map: parseRepoMap(JSON.stringify({ [SLUG]: mapped })),
      currentCheckout: { root: current, origin: URL },
      exists: existing(mapped, current),
      git: async () => {
        throw new Error('not a git repository');
      },
    });
    await expect(notRepo.resolve('jlucero805/AgentProcessSegments')).resolves.toMatchObject({
      kind: 'unresolved',
      reason: 'mapped-path-not-repo',
    });
  });

  it('falls back to the current checkout when its origin matches', async () => {
    const current = path.join(path.sep, 'current');
    const resolver = createTargetRepoResolver({
      currentCheckout: { root: current, origin: 'https://github.com/JLucero805/AgentProcessSegments.git' },
      exists: existing(current),
    });
    await expect(resolver.resolve('jlucero805/AgentProcessSegments')).resolves.toEqual({
      kind: 'resolved',
      target: 'jlucero805/AgentProcessSegments',
      path: current,
      source: 'current-checkout',
    });
  });

  it('reports unmapped remotes with an actionable map example', async () => {
    const resolver = createTargetRepoResolver({
      currentCheckout: { root: '/somewhere', origin: 'https://github.com/other/repo' },
    });
    for (const target of [
      URL,
      SLUG,
      'https://gitlab.com/Group/Repo.git',
    ]) {
      const result = await resolver.resolve(target);
      expect(result).toMatchObject({ kind: 'unresolved', reason: 'unmapped-remote' });
      const message = result.kind === 'unresolved' ? result.message : '';
      expect(message).toContain('APS_REPO_MAP');

      const exampleText = /\{[^{}]+\}/.exec(message)?.[0];
      expect(exampleText).toBeDefined();
      const example = JSON.parse(exampleText ?? '{}') as Record<string, string>;
      const [key, checkout] = Object.entries(example)[0] ?? [];
      expect(key).toBeDefined();
      expect(checkout).toBe('/absolute/path/to/checkout');
      const parsed = parseRepoMap(JSON.stringify({ [key as string]: checkout }));
      expect(parsed.get(normalizeRemoteIdentity(target) ?? '')).toBe(checkout);
    }
  });
});

describe('current checkout discovery', () => {
  it('reads the top level and origin from the injected git runner', async () => {
    const git: TargetRepoGitRunner = async (cwd, args) => {
      if (args[0] === 'rev-parse') return '/srv/checkout';
      if (args[0] === 'remote') return 'git@github.com:jlucero805/AgentProcessSegments.git';
      throw new Error(`unexpected git ${cwd}`);
    };
    await expect(discoverCurrentCheckout('/srv/checkout/subdir', git)).resolves.toEqual({
      root: '/srv/checkout',
      origin: 'git@github.com:jlucero805/AgentProcessSegments.git',
    });
  });

  it('returns null outside a checkout and tolerates a missing origin', async () => {
    await expect(
      discoverCurrentCheckout('/tmp', async () => {
        throw new Error('not a repository');
      }),
    ).resolves.toBeNull();
    await expect(
      discoverCurrentCheckout('/srv/checkout', async (_cwd, args) => {
        if (args[0] === 'rev-parse') return '/srv/checkout';
        throw new Error('no origin');
      }),
    ).resolves.toEqual({ root: '/srv/checkout', origin: null });
  });
});
