import { describe, expect, it, vi } from 'vitest';
import type { Engine } from '../src/clarify/engine.js';
import type { Request } from '../src/domain/request.js';
import type { RequestRepository } from '../src/requests/repository.js';
import { TerminalUnavailableError } from '../src/terminal/client.js';
import {
  HandoffError,
  HarnessTerminalService,
  SessionBusyError,
} from '../src/terminal/harness-service.js';
import { TerminalError } from '../src/terminal/store.js';
import type { TerminalBackend, TerminalSessionInfo } from '../src/terminal/types.js';

function request(overrides: Partial<Request> = {}): Request {
  return {
    id: 'req-1',
    title: 'Request',
    body: '',
    acceptanceCriteria: null,
    context: null,
    state: 'clarify',
    cellId: null,
    targetRepo: null,
    harness: null,
    model: null,
    effort: null,
    branch: null,
    agentStatus: 'idle',
    clarifyStarted: true,
    groomed: false,
    unchecked: false,
    kbDigest: true,
    digest: null,
    skills: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Request;
}

function session(overrides: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo {
  return {
    id: 'term-1',
    pid: 1,
    shell: 'opencode',
    cwd: '/tmp/req',
    createdAt: 1,
    lastActivityAt: Date.now(),
    attached: 0,
    alive: true,
    exitCode: null,
    kind: 'harness',
    key: 'request:req-1',
    ...overrides,
  };
}

function setup(options: { live?: boolean; sessions?: TerminalSessionInfo[] } = {}) {
  const current = request();
  const repo = {
    get: (id: string) => (id === current.id ? current : null),
    require: (id: string) => {
      if (id !== current.id) throw new Error('not found');
      return current;
    },
  } as unknown as RequestRepository;

  const prepareInteractive = vi.fn(async () => {
    // Production stores the worktree's branch on the request here.
    current.branch = 'aps/req-1';
    return {
      command: {
        cmd: 'opencode',
        args: ['--standalone', '--session', 'ses_1'],
        env: { OPENCODE_CONFIG_DIR: '/tmp/config' },
        cwd: '/tmp/req',
      },
      harnessId: 'opencode' as const,
      sessionId: 'ses_1',
      fingerprint: 'fp-1',
    };
  });
  const engine = {
    prepareInteractive,
    hasLive: vi.fn(() => options.live ?? false),
    markSessionStarted: vi.fn(),
    cancel: vi.fn(() => true),
    captureHumanTuiUsage: vi.fn(() => 0),
    resetHumanTuiCursor: vi.fn(),
  } as unknown as Engine;

  const sessions = [...(options.sessions ?? [])];
  const terminal = {
    status: vi.fn(async () => ({
      available: true,
      cwd: '/',
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
    })),
    ensureHarness: vi.fn(async () => {
      const created = session();
      sessions.push(created);
      return { session: created, created: true, sessions: [created] };
    }),
    listHarness: vi.fn(async (key?: string) =>
      sessions.filter((entry) => key === undefined || entry.key === key),
    ),
    stopHarness: vi.fn(async (key: string) => {
      const index = sessions.findIndex((entry) => entry.key === key);
      if (index >= 0) sessions.splice(index, 1);
      return index >= 0;
    }),
    close: vi.fn(async () => true),
  } as unknown as TerminalBackend;

  const errors = { error: vi.fn() };
  const service = new HarnessTerminalService({
    repo,
    engine,
    terminal,
    errors,
    idleMs: 60_000,
  });
  return { service, engine, terminal, repo, prepareInteractive, sessions, current, errors };
}

describe('HarnessTerminalService', () => {
  it('ensures a harness terminal from the server-resolved launch and marks the session started', async () => {
    const { service, terminal, prepareInteractive, engine } = setup();

    const result = await service.ensure('req-1', { cols: 90, rows: 30 });

    expect(result.created).toBe(true);
    expect(prepareInteractive).toHaveBeenCalledWith('req-1');
    expect(terminal.ensureHarness).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'request:req-1',
        command: 'opencode',
        args: ['--standalone', '--session', 'ses_1'],
        cols: 90,
        rows: 30,
        meta: expect.objectContaining({
          requestId: 'req-1',
          harness: 'opencode',
          sessionId: 'ses_1',
          fingerprint: 'fp-1',
        }),
      }),
    );
    expect(engine.markSessionStarted).toHaveBeenCalledWith('req-1');
  }, 30_000);

  it('reports the branch the first ensure stored, with one repository read per status call', async () => {
    const { service, repo } = setup();
    const require = vi.spyOn(repo, 'require');

    expect((await service.status('req-1')).branch).toBeNull();

    await service.ensure('req-1');
    require.mockClear();

    expect((await service.status('req-1')).branch).toBe('aps/req-1');
    expect(require).toHaveBeenCalledTimes(1);
    expect(require).toHaveBeenCalledWith('req-1');
  }, 30_000);

  it('reports a legacy or custom branch verbatim', async () => {
    const { service, current } = setup();
    current.branch = 'sbox/legacy-id';

    expect((await service.status('req-1')).branch).toBe('sbox/legacy-id');
  }, 30_000);

  it('refuses an ensure while a structured turn owns the conversation', async () => {
    const { service } = setup({ live: true });
    await expect(service.ensure('req-1')).rejects.toBeInstanceOf(SessionBusyError);
  }, 30_000);

  it('reports a disabled terminal as unavailable instead of spawning', async () => {
    const { service, terminal } = setup();
    vi.mocked(terminal.status).mockResolvedValue({
      available: false,
      cwd: '/',
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
      unavailableReason: 'disabled',
    });
    await expect(service.ensure('req-1')).rejects.toThrow(/disabled/i);
    expect(terminal.ensureHarness).not.toHaveBeenCalled();
  }, 30_000);

  it('stops an attached but idle harness before a turn', async () => {
    // Recent presence traffic does not count as input; only lastInputAt does.
    const old = session({
      attached: 1,
      lastActivityAt: Date.now(),
      lastInputAt: Date.now() - 61_000,
    });
    const { service, terminal } = setup({ sessions: [old] });

    await service.beforeTurn('req-1');

    expect(terminal.stopHarness).toHaveBeenCalledWith('request:req-1');
    expect(terminal.listHarness).toHaveBeenCalledWith('request:req-1');
  }, 30_000);

  it('defers the turn when a human is actively using the terminal', async () => {
    const active = session({ attached: 1, lastActivityAt: Date.now(), lastInputAt: Date.now() });
    const { service, terminal } = setup({ sessions: [active] });

    await expect(service.beforeTurn('req-1')).rejects.toBeInstanceOf(SessionBusyError);
    expect(terminal.stopHarness).not.toHaveBeenCalled();
  }, 30_000);

  it('refuses to start a turn if the terminal survived the stop sequence', async () => {
    const stuck = session({ attached: 0, lastActivityAt: Date.now() - 120_000 });
    const { service, terminal } = setup({ sessions: [stuck] });
    vi.mocked(terminal.listHarness).mockResolvedValue([stuck]);

    await expect(service.beforeTurn('req-1')).rejects.toBeInstanceOf(HandoffError);
  }, 30_000);

  it('translates a terminal stop failure into a handoff error and releases the lease', async () => {
    const stuck = session({ attached: 0, lastActivityAt: Date.now() - 120_000 });
    const { service, terminal, engine, errors } = setup({ sessions: [stuck] });
    const failure = new TerminalError(
      'harness terminal request:req-1 (pid 1) did not exit after the bounded grace',
    );
    vi.mocked(terminal.stopHarness).mockRejectedValueOnce(failure);

    const thrown = await service.beforeTurn('req-1').catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(HandoffError);
    expect((thrown as HandoffError).code).toBe('handoff_failed');
    expect((thrown as Error).cause).toBe(failure);
    expect(errors.error).toHaveBeenCalledWith('terminal.harness.handoff', failure, {
      request: 'req-1',
    });
    expect(engine.captureHumanTuiUsage).not.toHaveBeenCalled();

    await expect(service.ensure('req-1')).resolves.toBeDefined();
  }, 30_000);

  it('keeps the unavailable terminal behavior before a turn', async () => {
    const stuck = session({ attached: 0, lastActivityAt: Date.now() - 120_000 });
    const { service, terminal, engine } = setup({ sessions: [stuck] });
    vi.mocked(terminal.stopHarness).mockRejectedValueOnce(
      new TerminalUnavailableError('terminal daemon is unavailable'),
    );

    await expect(service.beforeTurn('req-1')).resolves.toBeUndefined();
    expect(engine.captureHumanTuiUsage).not.toHaveBeenCalled();
    service.afterTurn('req-1');
  }, 30_000);

  it('propagates a stop failure from close without capturing usage', async () => {
    const stuck = session({ attached: 0, lastActivityAt: Date.now() - 120_000 });
    const { service, terminal, engine, sessions } = setup({ sessions: [stuck] });
    const failure = new TerminalError(
      'harness terminal request:req-1 (pid 1) did not exit after the bounded grace',
    );
    vi.mocked(terminal.stopHarness).mockRejectedValueOnce(failure);

    await expect(service.close('req-1')).rejects.toBe(failure);
    expect(engine.captureHumanTuiUsage).not.toHaveBeenCalled();
    expect(sessions).toEqual([stuck]);
  }, 30_000);

  it('lets a human lane move preempt an actively used terminal', async () => {
    const active = session({ attached: 1, lastActivityAt: Date.now(), lastInputAt: Date.now() });
    const { service, terminal } = setup({ sessions: [active] });

    await service.beforeTurn('req-1', { preempt: true });

    expect(terminal.stopHarness).toHaveBeenCalledWith('request:req-1');
  }, 30_000);

  it('releases the lease after a turn and reports ownership', async () => {
    const active = session({ attached: 1, lastActivityAt: Date.now(), lastInputAt: Date.now() });
    const { service, current } = setup({ sessions: [active] });

    expect((await service.status('req-1')).owner).toBe('human');
    await expect(service.beforeTurn('req-1')).rejects.toBeInstanceOf(SessionBusyError);
    service.afterTurn('req-1');
    expect((await service.status('req-1')).owner).toBe('human');

    current.agentStatus = 'working';
    expect((await service.status('req-1')).agentStatus).toBe('working');
  }, 30_000);

  it('takes over, holds the lock against the master, and clears on hand-back', async () => {
    const active = session({
      attached: 1,
      lastActivityAt: Date.now(),
      lastInputAt: Date.now() - 120_000,
    });
    const { service, engine } = setup({ sessions: [active] });

    await service.takeOver('req-1');
    expect(engine.cancel).toHaveBeenCalledWith('req-1');
    expect((await service.status('req-1')).humanHeld).toBe(true);
    // Even an idle pane stays with the human while the hold is live.
    await expect(service.beforeTurn('req-1')).rejects.toBeInstanceOf(SessionBusyError);

    service.handBack('req-1');
    expect((await service.status('req-1')).humanHeld).toBe(false);
    await service.beforeTurn('req-1');
  }, 30_000);

  it('a human lane move preempts a manual hold', async () => {
    const active = session({ attached: 1, lastInputAt: Date.now() });
    const { service } = setup({ sessions: [active] });

    await service.takeOver('req-1');
    await service.beforeTurn('req-1', { preempt: true });

    expect((await service.status('req-1')).humanHeld).toBe(false);
  }, 30_000);

  it('closes every harness session for a request on dispose without a grace wait', async () => {
    const first = session({ id: 'term-1' });
    const second = session({ id: 'term-2', createdAt: 2 });
    const { service, terminal } = setup({ sessions: [first, second] });

    await service.closeForRequest('req-1');

    expect(terminal.close).toHaveBeenCalledWith('term-1');
    expect(terminal.close).toHaveBeenCalledWith('term-2');
  }, 30_000);
});
