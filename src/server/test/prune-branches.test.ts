import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import type { State } from '../src/domain/request.js';
import { main } from '../src/maintenance/prune-branches-cli.js';
import {
  applyDeletions,
  classifyHead,
  linkBranchToRequest,
  parseRemoteHeads,
  summarize,
  type BranchPruneEntry,
  type CommandResult,
  type CommandRunner,
  type RequestRef,
} from '../src/maintenance/prune-branches.js';
import { RequestRepository } from '../src/requests/repository.js';
import { tmpDir } from './tmp.js';

const MAIN = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const ID_DONE = '11111111-1111-4111-8111-111111111111';
const ID_LIVE = '22222222-2222-4222-8222-222222222222';
const ID_DROPPED = '33333333-3333-4333-8333-333333333333';

const ROWS: RequestRef[] = [
  { id: ID_DONE, state: 'done' },
  { id: ID_LIVE, state: 'finalize' },
  { id: ID_DROPPED, state: 'dropped' },
];

function result(code = 0, stdout = '', stderr = ''): CommandResult {
  return { code, stdout, stderr };
}

function entry(overrides: Partial<BranchPruneEntry> = {}): BranchPruneEntry {
  return {
    branch: 'aps/11111111-example',
    sha: HEAD,
    requestId: ID_DONE,
    state: 'done',
    terminal: true,
    merged: true,
    uniqueCommits: 0,
    decision: 'would-delete',
    reason: 'merged terminal request',
    ...overrides,
  };
}

function classifier(
  answers: Record<string, { ancestry: number; count?: string }>,
): CommandRunner {
  return async (_cwd, _command, args) => {
    if (args[0] === 'merge-base') {
      const sha = args[2] ?? '';
      const answer = answers[sha];
      return result(answer ? answer.ancestry : 128, '', 'unexpected sha');
    }
    if (args[0] === 'rev-list') {
      const range = args[args.length - 1] ?? '';
      const sha = range.split('..')[1] ?? '';
      const answer = answers[sha];
      return result(0, `${answer?.count ?? '0'}\n`);
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };
}

describe('parseRemoteHeads', () => {
  it('keeps only candidate heads and records main separately', () => {
    const parsed = parseRemoteHeads(
      [
        `${MAIN}\trefs/heads/main`,
        `${HEAD}\trefs/heads/aps/11111111-example`,
        `${HEAD}\trefs/heads/impl/22222222-example`,
        `${HEAD}\trefs/heads/sbox/33333333-example`,
        `${HEAD}\trefs/heads/feat/ignored`,
        `${HEAD}\trefs/heads/mainx`,
      ].join('\n'),
    );
    expect(parsed.mainSha).toBe(MAIN);
    expect(parsed.heads.map((head) => head.branch)).toEqual([
      'aps/11111111-example',
      'impl/22222222-example',
      'sbox/33333333-example',
    ]);
  });

  it('reports a missing main rather than inventing a base', () => {
    expect(parseRemoteHeads(`${HEAD}\trefs/heads/aps/11111111-example`).mainSha).toBeNull();
  });
});

describe('linkBranchToRequest', () => {
  it('resolves full UUID and leading-id branch names', () => {
    expect(linkBranchToRequest(`aps/${ID_DONE}`, ROWS)?.id).toBe(ID_DONE);
    expect(linkBranchToRequest('aps/11111111-slug', ROWS)?.id).toBe(ID_DONE);
  });

  it('uses a trailing id only when there is no leading 8-hex token', () => {
    expect(linkBranchToRequest('aps/cache-values-presence-33333333', ROWS)?.id).toBe(
      ID_DROPPED,
    );
  });

  it('treats the leading token as authoritative over a trailing id', () => {
    expect(linkBranchToRequest('impl/11111111-retire-33333333', ROWS)?.id).toBe(ID_DONE);
    expect(linkBranchToRequest('impl/99999999-retire-11111111', ROWS)).toBeNull();
  });

  it('leaves ambiguous or conflicting names unlinked', () => {
    expect(linkBranchToRequest('aps/no-request-id', ROWS)).toBeNull();
    expect(linkBranchToRequest('aps/not-leading-11111111-33333333', ROWS)).toBeNull();
    const collisions: RequestRef[] = [
      { id: 'abcdef12-0000-4000-8000-000000000001', state: 'done' },
      { id: 'abcdef12-0000-4000-8000-000000000002', state: 'done' },
    ];
    expect(linkBranchToRequest('aps/abcdef12-example', collisions)).toBeNull();
    expect(linkBranchToRequest('aps/example-abcdef12', collisions)).toBeNull();
  });
});

describe('classifyHead', () => {
  it('selects only terminal-linked merged heads for deletion', async () => {
    const cases = [
      {
        branch: 'aps/11111111-merged-done',
        sha: '1'.repeat(40),
        ancestry: 0,
        count: '0',
        decision: 'would-delete',
        requestId: ID_DONE,
      },
      {
        branch: 'aps/33333333-merged-dropped',
        sha: '2'.repeat(40),
        ancestry: 0,
        count: '0',
        decision: 'would-delete',
        requestId: ID_DROPPED,
      },
      {
        branch: 'aps/11111111-unique-done',
        sha: '3'.repeat(40),
        ancestry: 1,
        count: '3',
        decision: 'retain',
        requestId: ID_DONE,
      },
      {
        branch: 'aps/22222222-merged-live',
        sha: '4'.repeat(40),
        ancestry: 0,
        count: '0',
        decision: 'retain',
        requestId: ID_LIVE,
      },
      {
        branch: 'aps/unlinked-merged',
        sha: '5'.repeat(40),
        ancestry: 0,
        count: '0',
        decision: 'retain',
        requestId: null,
      },
    ];
    const git = classifier(
      Object.fromEntries(
        cases.map((item) => [item.sha, { ancestry: item.ancestry, count: item.count }]),
      ),
    );
    const entries: BranchPruneEntry[] = [];
    for (const item of cases) {
      entries.push(
        await classifyHead({
          repoPath: '/repo',
          mainSha: MAIN,
          head: { branch: item.branch, sha: item.sha },
          requests: ROWS,
          git,
        }),
      );
    }

    expect(entries.map((item) => [item.decision, item.requestId])).toEqual(
      cases.map((item) => [item.decision, item.requestId]),
    );
    expect(entries[2]?.merged).toBe(false);
    expect(entries[2]?.uniqueCommits).toBe(3);
    expect(entries[4]?.terminal).toBeNull();
  });

  it('retains git failures and contradictory proof as errors', async () => {
    const failed = await classifyHead({
      repoPath: '/repo',
      mainSha: MAIN,
      head: { branch: 'aps/11111111-failed', sha: '6'.repeat(40) },
      requests: ROWS,
      git: classifier({ ['6'.repeat(40)]: { ancestry: 128 } }),
    });
    expect(failed.decision).toBe('error');
    expect(failed.merged).toBeNull();

    const contradictory = await classifyHead({
      repoPath: '/repo',
      mainSha: MAIN,
      head: { branch: 'aps/11111111-contradictory', sha: '7'.repeat(40) },
      requests: ROWS,
      git: classifier({ ['7'.repeat(40)]: { ancestry: 0, count: '2' } }),
    });
    expect(contradictory.decision).toBe('error');
    expect(contradictory.reason).toContain('disagreed');
  });

  it('reconciles summary buckets and error counts', () => {
    const entries: BranchPruneEntry[] = [
      entry(),
      entry({ branch: 'aps/11111111-unique', merged: false, uniqueCommits: 2, decision: 'retain' }),
      entry({
        branch: 'aps/22222222-live',
        requestId: ID_LIVE,
        state: 'finalize',
        terminal: false,
        decision: 'retain',
      }),
      entry({
        branch: 'aps/unlinked',
        requestId: null,
        state: null,
        terminal: null,
        decision: 'retain',
      }),
      entry({
        branch: 'aps/33333333-error',
        requestId: ID_DROPPED,
        state: 'dropped',
        merged: null,
        uniqueCommits: null,
        decision: 'error',
      }),
    ];
    const summary = summarize('dry-run', MAIN, entries, []);
    expect(summary.counts).toEqual({
      candidateHeads: 5,
      terminalLinked: { total: 3, merged: 1, unique: 1 },
      nonTerminalLinked: { total: 1, merged: 1, unique: 0 },
      unlinked: { total: 1, merged: 1, unique: 0 },
      errors: 1,
    });
    expect(summary.deleted).toEqual([]);
  });
});

describe('applyDeletions', () => {
  function gateRunner(options: {
    branch: string;
    worktreeOutput?: string;
    remoteLines?: string[];
    pushCode?: number;
    verifyOutput?: string;
  }): { git: CommandRunner; gh: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const git: CommandRunner = async (_cwd, _command, args) => {
      calls.push(args);
      if (args[0] === 'worktree') {
        return result(
          0,
          options.worktreeOutput ??
            'worktree /repo\nHEAD aaaa\nbranch refs/heads/main\n',
        );
      }
      if (args[0] === 'ls-remote' && args.includes('refs/heads/main')) {
        return result(0, (options.remoteLines ?? [
          `${MAIN}\trefs/heads/main`,
          `${HEAD}\trefs/heads/${options.branch}`,
        ]).join('\n'));
      }
      if (args[0] === 'ls-remote') {
        return result(0, options.verifyOutput ?? '');
      }
      if (args[0] === 'merge-base') return result(0);
      if (args[0] === 'push') return result(options.pushCode ?? 0);
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    };
    const gh: CommandRunner = async (_cwd, _command, args) => {
      calls.push(['gh', ...args]);
      return result(0, '[]');
    };
    return { git, gh, calls };
  }

  it('deletes one eligible branch with an explicit non-force push', async () => {
    const branch = 'aps/11111111-example';
    const { git, gh, calls } = gateRunner({ branch });
    const applied = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git,
      gh,
    });
    expect(applied.entries[0]?.decision).toBe('deleted');
    expect(applied.deleted).toEqual([{ branch, sha: HEAD }]);
    const push = calls.find((args) => args[0] === 'push');
    expect(push).toEqual(['push', 'origin', '--delete', branch]);
    expect(push?.some((arg) => arg.includes('force') || arg.includes('*'))).toBe(false);
  });

  it('retains a branch that is checked out locally', async () => {
    const branch = 'aps/11111111-example';
    const { git, gh, calls } = gateRunner({
      branch,
      worktreeOutput: `worktree /repo\nHEAD aaaa\nbranch refs/heads/${branch}\n`,
    });
    const applied = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git,
      gh,
    });
    expect(applied.entries[0]?.decision).toBe('retain');
    expect(applied.entries[0]?.reason).toContain('checked out');
    expect(calls.some((args) => args[0] === 'push')).toBe(false);
  });

  it('retains a branch with an open PR and fails closed when gh errors', async () => {
    const branch = 'aps/11111111-example';
    const withPr: CommandRunner = async () =>
      result(0, JSON.stringify([{ number: 3, url: 'https://example/pr/3' }]));
    const blocked = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git: gateRunner({ branch }).git,
      gh: withPr,
    });
    expect(blocked.entries[0]?.decision).toBe('retain');
    expect(blocked.entries[0]?.reason).toContain('open PR');

    const unavailable: CommandRunner = async () => result(1, '', 'gh not authenticated');
    const failed = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git: gateRunner({ branch }).git,
      gh: unavailable,
    });
    expect(failed.entries[0]?.decision).toBe('error');
    expect(failed.entries[0]?.reason).toContain('open PR check failed');
  });

  it('retains when the request is no longer terminal or the head moved', async () => {
    const branch = 'aps/11111111-example';
    const notTerminal = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ({ id: ID_DONE, state: 'finalize' }),
      git: gateRunner({ branch }).git,
      gh: gateRunner({ branch }).gh,
    });
    expect(notTerminal.entries[0]?.decision).toBe('retain');
    expect(notTerminal.entries[0]?.reason).toContain('no longer terminal');

    const moved = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git: gateRunner({
        branch,
        remoteLines: [`${MAIN}\trefs/heads/main`, `${'c'.repeat(40)}\trefs/heads/${branch}`],
      }).git,
      gh: gateRunner({ branch }).gh,
    });
    expect(moved.entries[0]?.decision).toBe('retain');
    expect(moved.entries[0]?.reason).toContain('head moved');
  });

  it('halts all remaining deletes when main moves and reports delete failures', async () => {
    const branch = 'aps/11111111-example';
    const movedMain = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch }), entry({ branch: 'aps/33333333-second' })],
      getRequest: () => ROWS[0] ?? null,
      git: gateRunner({
        branch,
        remoteLines: [`${'d'.repeat(40)}\trefs/heads/main`, `${HEAD}\trefs/heads/${branch}`],
      }).git,
      gh: gateRunner({ branch }).gh,
    });
    expect(movedMain.entries.every((item) => item.decision === 'error')).toBe(true);
    expect(movedMain.entries[1]?.reason).toContain('main moved');

    const failed = await applyDeletions({
      repoPath: '/repo',
      mainSha: MAIN,
      entries: [entry({ branch })],
      getRequest: () => ROWS[0] ?? null,
      git: gateRunner({ branch, pushCode: 1 }).git,
      gh: gateRunner({ branch }).gh,
    });
    expect(failed.entries[0]?.decision).toBe('error');
    expect(failed.deleted).toEqual([]);
  });
});

describe('prune-branches CLI', () => {
  it('defaults to dry-run and never invokes a push', async () => {
    const dir = tmpDir('prune-cli');
    const dbPath = path.join(dir, 'brain.sqlite');
    const repoPath = path.join(dir, 'repo');
    const db = openDb(dbPath);
    const requests = new RequestRepository(db);
    const created = requests.create({ title: 'terminal request' });
    db.prepare('UPDATE requests SET state = ? WHERE id = ?').run('done' satisfies State, created.id);
    db.close();

    const calls: string[][] = [];
    const git: CommandRunner = async (_cwd, _command, args) => {
      calls.push(args);
      if (args[0] === 'fetch') return result(0);
      if (args[0] === 'ls-remote' && args[1] === '--heads' && args.length === 3) {
        return result(
          0,
          `${MAIN}\trefs/heads/main\n${HEAD}\trefs/heads/aps/${created.id.slice(0, 8)}-example\n`,
        );
      }
      if (args[0] === 'merge-base') return result(0);
      if (args[0] === 'rev-list') return result(0, '0\n');
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    };
    const gh: CommandRunner = async () => {
      throw new Error('dry-run must not call gh');
    };
    let output = '';
    let errors = '';
    const code = await main(['--db', dbPath, '--repo', repoPath], {
      git,
      gh,
      stdout: (text) => {
        output += text;
      },
      stderr: (text) => {
        errors += text;
      },
    });

    expect(code).toBe(0);
    expect(errors).toBe('');
    expect(calls.some((args) => args[0] === 'push')).toBe(false);
    const summary = JSON.parse(output.slice(output.indexOf('{'))) as {
      mode: string;
      deleted: unknown[];
      counts: { terminalLinked: { total: number; merged: number } };
    };
    expect(summary.mode).toBe('dry-run');
    expect(summary.deleted).toEqual([]);
    expect(summary.counts.terminalLinked).toMatchObject({ total: 1, merged: 1 });
  });
});
