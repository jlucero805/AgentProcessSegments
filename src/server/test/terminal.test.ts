import { tmpDir } from './tmp.js';
import { controlledPty, controlledSpawn, controlledSpawnQueue } from './terminal-pty.js';
import { describe, expect, it, vi } from 'vitest';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { InProcessTerminal } from '../src/terminal/in-process.js';
import {
  SessionStore,
  TerminalError,
  type SessionAttachment,
} from '../src/terminal/store.js';
import type {
  TerminalEvent,
  TerminalHarnessSpec,
  TerminalStreamEvent,
} from '../src/terminal/types.js';

// A PTY spends an unpredictable amount of time starting and exiting under load; waits are
// bounded but generous so a slow host passes and a regression still fails inside the
// default test timeout.
const WAIT_TIMEOUT_MS = 2000;

let sizeMarker = 0;

function harnessSpec(key: string, fingerprint = 'config-one'): TerminalHarnessSpec {
  const requestId = key.replace(/^request:/, '');
  return {
    key,
    cwd: tmpDir(`harness-${requestId}`),
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000);'],
    env: {},
    meta: {
      scope: 'request',
      requestId,
      harness: 'opencode',
      sessionId: `ses_${requestId}`,
      fingerprint,
    },
  };
}

/**
 * `stty size` reports the PTY's current rows and columns. Give every probe a unique
 * marker so output from an earlier resize cannot satisfy a later assertion.
 */
async function expectPtySizeWith(
  write: (data: string) => void,
  events: TerminalStreamEvent[],
  cols: number,
  rows: number,
): Promise<void> {
  const marker = `APS_SIZE_${(sizeMarker += 1)}`;
  write(`printf "${marker}:%s\\n" "$(stty size)"\n`);
  await vi.waitFor(
    () =>
      expect(
        events.some((event) => event.t === 'data' && event.data.includes(`${marker}:${rows} ${cols}`)),
      ).toBe(true),
    { timeout: WAIT_TIMEOUT_MS },
  );
}

async function expectPtySize(
  store: SessionStore,
  id: string,
  events: TerminalStreamEvent[],
  cols: number,
  rows: number,
): Promise<void> {
  await expectPtySizeWith((data) => store.write(id, data), events, cols, rows);
}

describe('SessionStore', () => {
  it('reports availability, lists sessions, and refuses to create when disabled', () => {
    const store = new SessionStore(false, tmpDir('terminal'));
    expect(store.status()).toMatchObject({
      available: false,
      unavailableReason: 'disabled',
      sessions: 0,
      alive: 0,
      exited: 0,
    });
    expect(store.list()).toEqual([]);
    expect(() => store.create()).toThrowError(TerminalError);
  }, 30_000);

  it('ensures one session and reuses it across opens', () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const first = store.ensure({ cols: 80, rows: 24 });
    expect(first.created).toBe(true);
    expect(first.sessions).toHaveLength(1);
    expect(first.sessions[0]?.id).toBe(first.session.id);
    expect(store.status()).toMatchObject({ sessions: 1, alive: 1, exited: 0 });

    const second = store.ensure();
    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    expect(second.sessions).toHaveLength(1);
    store.closeAll();
  }, 30_000);

  it('reuses the newest live session, then the newest exited one', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const older = store.create();
    const newer = store.create();
    store.write(newer.id, 'exit\n');
    await vi.waitFor(
      () => expect(store.list().find((session) => session.id === newer.id)?.alive).toBe(false),
      { timeout: WAIT_TIMEOUT_MS },
    );
    expect(store.status()).toMatchObject({ sessions: 2, alive: 1, exited: 1 });

    const live = store.ensure();
    expect(live.created).toBe(false);
    expect(live.session.id).toBe(older.id);

    store.write(older.id, 'exit\n');
    await vi.waitFor(() => expect(store.list().every((session) => !session.alive)).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });

    const dead = store.ensure();
    expect(dead.created).toBe(false);
    expect(dead.session.id).toBe(newer.id);
    expect(dead.sessions).toHaveLength(2);
    store.closeAll();
  }, 30_000);

  it('reuses a session instead of refusing at the cap', () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const ids = Array.from({ length: 4 }, () => store.create().id);
    const ensured = store.ensure();
    expect(ensured.created).toBe(false);
    expect(ids).toContain(ensured.session.id);
    expect(store.list()).toHaveLength(4);
    store.closeAll();
  }, 30_000);

  it('closes only a session with no attached listener', () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create();
    const attachment = store.attach(created.id, () => {});
    expect(attachment).not.toBeNull();

    expect(store.closeIfUnattached(created.id)).toBe('attached');
    expect(store.list()).toHaveLength(1);

    attachment?.detach();
    expect(store.closeIfUnattached(created.id)).toBe('closed');
    expect(store.list()).toEqual([]);
    expect(store.closeIfUnattached('ghost')).toBe('missing');
  }, 30_000);

  it('refuses to ensure when the terminal is disabled', () => {
    const store = new SessionStore(false, tmpDir('terminal'));
    expect(() => store.ensure()).toThrowError(TerminalError);
    expect(store.list()).toEqual([]);
  }, 30_000);

  it('tracks real input separately from attach, focus, and resize traffic', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const spec: TerminalHarnessSpec = {
      key: 'request:req-input',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      env: {},
      meta: {
        scope: 'request' as const,
        requestId: 'req-input',
        harness: 'opencode',
        sessionId: 'ses_input',
        fingerprint: 'config-input',
      },
    };
    let attachment: SessionAttachment | null = null;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      try {
        const first = await store.ensureHarness(spec);
        expect(first.session.lastInputAt).toBe(0);

        clock.mockReturnValue(2_000);
        attachment = store.attach(first.session.id, () => {});
        expect(attachment?.session.lastActivityAt).toBe(2_000);
        expect(attachment?.session.lastInputAt).toBe(0);

        attachment?.resize(100, 30);
        attachment?.focus(100, 30);
        expect(store.listHarness(spec.key)[0]?.lastInputAt).toBe(0);

        clock.mockReturnValue(3_000);
        store.write(first.session.id, '');
        expect(store.listHarness(spec.key)[0]?.lastInputAt).toBe(3_000);

        clock.mockReturnValue(4_000);
        const again = await store.ensureHarness(spec);
        expect(again.created).toBe(false);
        // Re-ensure never invents input; the last real keystroke still owns the lease.
        expect(again.session.lastInputAt).toBe(3_000);
      } finally {
        // stopHarness bounds its wait with Date.now(); restore the real clock first.
        clock.mockRestore();
      }
      attachment?.detach();
      await store.stopHarness(spec.key);
    } finally {
      attachment?.detach();
      store.closeAll();
    }
  }, 30_000);

  it('reuses one harness session per request and keeps it out of the shell pool', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const spec = {
      key: 'request:req-1',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: [
        '-e',
        "process.stdout.write('harness ready\\n'); setInterval(() => {}, 1000);",
      ],
      env: { APS_TEST_MARKER: 'one' },
      meta: {
        scope: 'request' as const,
        requestId: 'req-1',
        harness: 'opencode',
        sessionId: 'ses_123',
        fingerprint: 'config-one',
      },
    };

    const first = await store.ensureHarness(spec);
    expect(first.created).toBe(true);
    expect(first.session).toMatchObject({
      kind: 'harness',
      key: 'request:req-1',
      harness: spec.meta,
    });
    expect(store.list()).toEqual([]);
    expect(store.status()).toMatchObject({ sessions: 0, alive: 0 });
    expect(store.listHarness('request:req-1')).toHaveLength(1);

    const again = await store.ensureHarness(spec);
    expect(again.created).toBe(false);
    expect(again.session.id).toBe(first.session.id);

    const changed = await store.ensureHarness({
      ...spec,
      meta: { ...spec.meta, fingerprint: 'config-two' },
    });
    expect(changed.created).toBe(true);
    expect(changed.session.id).not.toBe(first.session.id);
    expect(store.listHarness('request:req-1')).toHaveLength(1);

    await expect(store.stopHarness('request:req-1')).resolves.toBe(true);
    expect(store.listHarness('request:req-1')).toEqual([]);
    store.closeAll();
  }, 30_000);

  it('keeps a harness session for retry when it survives the bounded kill sequence', async () => {
    vi.useFakeTimers();
    try {
      const controlled = controlledPty();
      const store = new SessionStore(true, tmpDir('harness-retry'), {
        spawn: controlledSpawn(controlled.pty),
      });
      const spec: TerminalHarnessSpec = {
        key: 'request:req-retry',
        cwd: tmpDir('harness-cwd'),
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        env: {},
        meta: {
          scope: 'request',
          requestId: 'req-retry',
          harness: 'opencode',
          sessionId: 'ses_retry',
          fingerprint: 'config-retry',
        },
      };
      const created = await store.ensureHarness(spec);
      const closed: TerminalEvent[] = [];
      const attachment = store.attach(created.session.id, (event) => {
        if (event.t === 'closed') closed.push(event);
      });
      expect(attachment).not.toBeNull();

      const stopping = store.stopHarness(spec.key);
      const failure = stopping.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(4_000);
      const error = await failure;

      expect(error).toBeInstanceOf(TerminalError);
      expect((error as Error).message).toContain(spec.key);
      expect((error as Error).message).toContain(String(controlled.pty.pid));
      expect(controlled.writes).toEqual(['\x03']);
      expect(controlled.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(closed).toEqual([]);
      expect(store.listHarness(spec.key)).toHaveLength(1);
      expect(store.listHarness(spec.key)[0]?.alive).toBe(true);
      expect(store.attach(created.session.id, () => {})).not.toBeNull();

      controlled.exit(0);
      await expect(store.stopHarness(spec.key)).resolves.toBe(true);
      expect(store.listHarness(spec.key)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('queues a stop behind a replacement and clears the replacement too', async () => {
    const oldPty = controlledPty(43_301);
    const replacement = controlledPty(43_302);
    const queue = controlledSpawnQueue([oldPty.pty, replacement.pty]);
    const store = new SessionStore(true, tmpDir('harness-queue-stop'), {
      spawn: queue.spawn,
    });
    try {
      const spec = harnessSpec('request:req-queue-stop');
      const first = await store.ensureHarness(spec);
      let ensureSettled = false;
      const replacing = store.ensureHarness({
        ...spec,
        meta: { ...spec.meta, fingerprint: 'config-two' },
      });
      void replacing.then(
        () => {
          ensureSettled = true;
        },
        () => {
          ensureSettled = true;
        },
      );
      await vi.waitFor(() => expect(oldPty.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      const stopping = store.stopHarness(spec.key);
      await Promise.resolve();
      expect(oldPty.writes).toEqual(['\x03']);
      expect(oldPty.signals).toEqual([]);
      expect(ensureSettled).toBe(false);

      oldPty.exit(0);
      const replaced = await replacing;
      expect(replaced.created).toBe(true);
      expect(replaced.session.id).not.toBe(first.session.id);
      expect(replaced.session.id).toBe(store.listHarness(spec.key)[0]?.id);
      expect(store.close(first.session.id)).toBe(false);
      expect(store.listHarness(spec.key)).toMatchObject([
        { id: replaced.session.id, alive: true },
      ]);
      await vi.waitFor(() => expect(replacement.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      replacement.exit(0);
      await expect(stopping).resolves.toBe(true);
      expect(store.listHarness(spec.key)).toEqual([]);
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it('lets a queued ensure create the next generation after a stop finishes', async () => {
    const oldPty = controlledPty(43_303);
    const replacement = controlledPty(43_304);
    const queue = controlledSpawnQueue([oldPty.pty, replacement.pty]);
    const store = new SessionStore(true, tmpDir('harness-queue-ensure'), {
      spawn: queue.spawn,
    });
    try {
      const spec = harnessSpec('request:req-queue-ensure');
      await store.ensureHarness(spec);
      const stopping = store.stopHarness(spec.key);
      await vi.waitFor(() => expect(oldPty.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      const replacing = store.ensureHarness({
        ...spec,
        meta: { ...spec.meta, fingerprint: 'config-two' },
      });
      await Promise.resolve();
      expect(oldPty.writes).toEqual(['\x03']);
      expect(oldPty.signals).toEqual([]);
      expect(queue.count()).toBe(1);

      oldPty.exit(0);
      await expect(stopping).resolves.toBe(true);

      const replaced = await replacing;
      expect(replaced.created).toBe(true);
      expect(queue.count()).toBe(2);
      expect(store.listHarness(spec.key)).toMatchObject([
        { id: replaced.session.id, pid: replacement.pty.pid, alive: true },
      ]);
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it('cancels a pending replacement when its old session is explicitly closed', async () => {
    const oldPty = controlledPty(43_305);
    const later = controlledPty(43_306);
    const queue = controlledSpawnQueue([oldPty.pty, later.pty]);
    const store = new SessionStore(true, tmpDir('harness-close-cancel'), {
      spawn: queue.spawn,
    });
    try {
      const spec = harnessSpec('request:req-close-cancel');
      const first = await store.ensureHarness(spec);
      const replacing = store.ensureHarness({
        ...spec,
        meta: { ...spec.meta, fingerprint: 'config-two' },
      });
      const failure = replacing.catch((error: unknown) => error);
      await vi.waitFor(() => expect(oldPty.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      expect(store.close(first.session.id)).toBe(true);
      oldPty.exit(0);
      const error = await failure;
      expect(error).toBeInstanceOf(TerminalError);
      expect((error as Error).message).toContain(spec.key);
      expect((error as Error).message).toContain('canceled');
      expect((error as Error).message).toContain('closed');
      expect(queue.count()).toBe(1);
      expect(store.listHarness(spec.key)).toEqual([]);

      const reopened = await store.ensureHarness(spec);
      expect(reopened.created).toBe(true);
      expect(queue.count()).toBe(2);
      expect(store.listHarness(spec.key)).toMatchObject([
        { id: reopened.session.id, pid: later.pty.pid, alive: true },
      ]);
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it('cancels a pending replacement when all sessions are closed', async () => {
    const oldPty = controlledPty(43_307);
    const unused = controlledPty(43_308);
    const queue = controlledSpawnQueue([oldPty.pty, unused.pty]);
    const store = new SessionStore(true, tmpDir('harness-close-all-cancel'), {
      spawn: queue.spawn,
    });
    try {
      const spec = harnessSpec('request:req-close-all-cancel');
      await store.ensureHarness(spec);
      const replacing = store.ensureHarness({
        ...spec,
        meta: { ...spec.meta, fingerprint: 'config-two' },
      });
      const failure = replacing.catch((error: unknown) => error);
      await vi.waitFor(() => expect(oldPty.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      store.closeAll();
      oldPty.exit(0);
      const error = await failure;
      expect(error).toBeInstanceOf(TerminalError);
      expect((error as Error).message).toContain(spec.key);
      expect(queue.count()).toBe(1);
      expect(store.listHarness(spec.key)).toEqual([]);
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it('does not block an unrelated key behind a slow replacement', async () => {
    const aOld = controlledPty(43_309);
    const bPty = controlledPty(43_310);
    const aReplacement = controlledPty(43_311);
    const queue = controlledSpawnQueue([aOld.pty, bPty.pty, aReplacement.pty]);
    const store = new SessionStore(true, tmpDir('harness-key-isolation'), {
      spawn: queue.spawn,
    });
    try {
      const aSpec = harnessSpec('request:req-key-a');
      const bSpec = harnessSpec('request:req-key-b');
      const aFirst = await store.ensureHarness(aSpec);
      let aSettled = false;
      const aReplacing = store.ensureHarness({
        ...aSpec,
        meta: { ...aSpec.meta, fingerprint: 'config-two' },
      });
      void aReplacing.then(
        () => {
          aSettled = true;
        },
        () => {
          aSettled = true;
        },
      );
      await vi.waitFor(() => expect(aOld.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });

      const bFirst = await store.ensureHarness(bSpec);
      expect(bFirst.created).toBe(true);
      const stoppingB = store.stopHarness(bSpec.key);
      await vi.waitFor(() => expect(bPty.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });
      bPty.exit(0);
      await expect(stoppingB).resolves.toBe(true);
      expect(aSettled).toBe(false);
      expect(queue.count()).toBe(2);
      expect(store.listHarness(bSpec.key)).toEqual([]);
      expect(store.listHarness(aSpec.key)).toMatchObject([
        { id: aFirst.session.id, alive: true },
      ]);

      aOld.exit(0);
      const aNext = await aReplacing;
      expect(aNext.created).toBe(true);
      expect(aNext.session.pid).toBe(aReplacement.pty.pid);
      const stoppingA = store.stopHarness(aSpec.key);
      await vi.waitFor(() => expect(aReplacement.writes).toEqual(['\x03']), {
        timeout: WAIT_TIMEOUT_MS,
      });
      aReplacement.exit(0);
      await expect(stoppingA).resolves.toBe(true);
      expect(store.listHarness(aSpec.key)).toEqual([]);
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it('waits for a live harness to exit before creating its replacement', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const spec: TerminalHarnessSpec = {
      key: 'request:req-replace-live',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: [
        '-e',
        "process.on('SIGINT', () => { process.stdout.write('HARNESS_INTERRUPTED\\n'); }); process.stdout.write('HARNESS_READY\\n'); setInterval(() => {}, 1000);",
      ],
      env: {},
      meta: {
        scope: 'request',
        requestId: 'req-replace-live',
        harness: 'opencode',
        sessionId: 'ses_replace',
        fingerprint: 'config-one',
      },
    };

    const first = await store.ensureHarness(spec);
    let ready = false;
    let during: { ids: string[]; alive: boolean[] } | null = null;
    const attachment = store.attach(first.session.id, (event) => {
      if (event.t !== 'data') return;
      if (event.data.includes('HARNESS_READY')) ready = true;
      if (event.data.includes('HARNESS_INTERRUPTED')) {
        const current = store.listHarness(spec.key);
        during = {
          ids: current.map((session) => session.id),
          alive: current.map((session) => session.alive),
        };
      }
    });
    if (attachment?.buffer.includes('HARNESS_READY')) ready = true;
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: WAIT_TIMEOUT_MS });

    const pending = store.ensureHarness({
      ...spec,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      meta: { ...spec.meta, fingerprint: 'config-two' },
    });
    await vi.waitFor(() => expect(during).not.toBeNull(), { timeout: WAIT_TIMEOUT_MS });
    attachment?.detach();

    // The old TUI ignores Ctrl-C, so it is still alive and alone while the
    // replacement waits for the interrupt grace to expire.
    expect(during).toEqual({ ids: [first.session.id], alive: [true] });

    const changed = await pending;
    expect(changed.created).toBe(true);
    expect(changed.session.id).not.toBe(first.session.id);
    expect(changed.session.pid).not.toBe(first.session.pid);
    expect(store.listHarness(spec.key)).toMatchObject([
      { id: changed.session.id, alive: true },
    ]);
    await expectProcessGone(first.session.pid, { timeoutMs: PROCESS_GONE_TIMEOUT_MS });

    await store.stopHarness(spec.key);
    store.closeAll();
  }, PROCESS_GONE_TIMEOUT_MS + 30_000);

  it('replaces an exited harness without running the interrupt grace', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const spec: TerminalHarnessSpec = {
      key: 'request:req-replace-exited',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: ['-e', 'process.exit(0);'],
      env: {},
      meta: {
        scope: 'request',
        requestId: 'req-replace-exited',
        harness: 'opencode',
        sessionId: 'ses_exited',
        fingerprint: 'config-one',
      },
    };

    const first = await store.ensureHarness(spec);
    await vi.waitFor(
      () => expect(store.listHarness(spec.key)[0]?.alive).toBe(false),
      { timeout: WAIT_TIMEOUT_MS },
    );
    const started = Date.now();
    const changed = await store.ensureHarness({
      ...spec,
      meta: { ...spec.meta, fingerprint: 'config-two' },
    });
    expect(Date.now() - started).toBeLessThan(1_900);
    expect(changed.created).toBe(true);
    expect(changed.session.id).not.toBe(first.session.id);
    expect(store.listHarness(spec.key)).toMatchObject([
      { id: changed.session.id, alive: true },
    ]);

    await store.stopHarness(spec.key);
    store.closeAll();
  }, 30_000);

  it('serializes concurrent ensures for one key so only one harness is created', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const spec: TerminalHarnessSpec = {
      key: 'request:req-concurrent',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      env: {},
      meta: {
        scope: 'request',
        requestId: 'req-concurrent',
        harness: 'opencode',
        sessionId: 'ses_concurrent',
        fingerprint: 'config-one',
      },
    };

    const [firstA, firstB] = await Promise.all([
      store.ensureHarness(spec),
      store.ensureHarness(spec),
    ]);
    expect(firstA.session.id).toBe(firstB.session.id);
    expect([firstA.created, firstB.created].filter(Boolean)).toHaveLength(1);
    expect(store.listHarness(spec.key)).toHaveLength(1);

    const changedSpec: TerminalHarnessSpec = {
      ...spec,
      meta: { ...spec.meta, fingerprint: 'config-two' },
    };
    const [changedA, changedB] = await Promise.all([
      store.ensureHarness(changedSpec),
      store.ensureHarness(changedSpec),
    ]);
    expect(changedA.session.id).toBe(changedB.session.id);
    expect(changedA.session.id).not.toBe(firstA.session.id);
    expect([changedA.created, changedB.created].filter(Boolean)).toHaveLength(1);
    expect(store.listHarness(spec.key)).toMatchObject([
      { id: changedA.session.id, alive: true },
    ]);

    await store.stopHarness(spec.key);
    store.closeAll();
  }, 30_000);

  it('does not let harness sessions consume the desktop shell cap', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    for (let index = 0; index < 4; index += 1) {
      await store.ensureHarness({
        key: `request:r${index}`,
        cwd: tmpDir('harness-cwd'),
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        env: {},
        meta: {
          scope: 'request',
          requestId: `r${index}`,
          harness: 'opencode',
          sessionId: `ses_${index}`,
          fingerprint: 'one',
        },
      });
    }
    expect(store.list()).toEqual([]);
    const shell = store.ensure();
    expect(shell.created).toBe(true);
    expect(store.list()).toHaveLength(1);
    store.closeAll();
  }, 30_000);

  it('lets a single attachment resize without a focus claim', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create({ cols: 80, rows: 24 });
    const events: TerminalStreamEvent[] = [];
    const attachment = store.attach(created.id, (event) => events.push(event));
    expect(attachment).not.toBeNull();

    attachment?.resize(90, 30);
    await expectPtySize(store, created.id, events, 90, 30);

    attachment?.resize(100, 40);
    await expectPtySize(store, created.id, events, 100, 40);

    attachment?.detach();
    store.closeAll();
  }, 30_000);

  it('lets only the focused attachment resize while an owner exists', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create({ cols: 80, rows: 24 });
    const eventsA: TerminalStreamEvent[] = [];
    const eventsB: TerminalStreamEvent[] = [];
    const first = store.attach(created.id, (event) => eventsA.push(event));
    const second = store.attach(created.id, (event) => eventsB.push(event));
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    first?.focus(80, 24);
    await expectPtySize(store, created.id, eventsA, 80, 24);

    second?.resize(120, 40);
    await expectPtySize(store, created.id, eventsA, 80, 24);

    second?.focus(120, 40);
    await expectPtySize(store, created.id, eventsB, 120, 40);

    first?.resize(100, 30);
    await expectPtySize(store, created.id, eventsB, 120, 40);

    first?.focus(100, 30);
    await expectPtySize(store, created.id, eventsA, 100, 30);

    first?.detach();
    second?.detach();
    store.closeAll();
  }, 30_000);

  it('keeps legacy last-write-wins when no attachment claims focus', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create({ cols: 80, rows: 24 });
    const events: TerminalStreamEvent[] = [];
    const first = store.attach(created.id, (event) => events.push(event));
    const second = store.attach(created.id, (event) => events.push(event));

    first?.resize(80, 24);
    await expectPtySize(store, created.id, events, 80, 24);

    second?.resize(120, 40);
    await expectPtySize(store, created.id, events, 120, 40);

    first?.detach();
    second?.detach();
    store.closeAll();
  }, 30_000);

  it('releases resize ownership when the owner detaches', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create({ cols: 80, rows: 24 });
    const events: TerminalStreamEvent[] = [];
    const owner = store.attach(created.id, () => {});
    const other = store.attach(created.id, (event) => events.push(event));

    owner?.focus(80, 24);
    other?.resize(120, 40);
    await expectPtySize(store, created.id, events, 80, 24);

    owner?.detach();
    other?.resize(120, 40);
    await expectPtySize(store, created.id, events, 120, 40);

    other?.detach();
    store.closeAll();
  }, 30_000);

  it('keeps a shell alive across detach/attach and replays scrollback', async () => {
    const cwd = tmpDir('terminal');
    const store = new SessionStore(true, cwd);
    const created = store.create({ cols: 80, rows: 24 });
    expect(store.list()).toHaveLength(1);
    expect(created.cwd).toBe(cwd);
    expect(store.status()).toMatchObject({ sessions: 1, alive: 1, exited: 0 });

    const firstEvents: TerminalStreamEvent[] = [];
    const first = store.attach(created.id, (event) => firstEvents.push(event));
    expect(first).not.toBeNull();
    store.write(created.id, 'printf "TERMINAL_OK\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          firstEvents.some((event) => event.t === 'data' && event.data.includes('TERMINAL_OK')),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    first?.detach();

    const second = store.attach(created.id, () => {});
    expect(second?.buffer).toContain('TERMINAL_OK');
    expect(second?.session.alive).toBe(true);
    second?.detach();

    // Attach before writing so a fast exit cannot land before a listener exists.
    const exitEvents: TerminalStreamEvent[] = [];
    store.attach(created.id, (event) => exitEvents.push(event));
    store.write(created.id, 'exit\n');
    await vi.waitFor(() => expect(exitEvents.some((event) => event.t === 'exit')).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });
    expect(store.list()[0]?.alive).toBe(false);
    expect(store.list()[0]?.exitCode).not.toBeNull();
    expect(store.status()).toMatchObject({ sessions: 1, alive: 0, exited: 1 });
    expect(store.close(created.id)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(store.status()).toMatchObject({ sessions: 0, alive: 0, exited: 0 });
  }, 30_000);

  it('caps live sessions and evicts the oldest exited session at the limit', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const liveIds = Array.from({ length: 4 }, () => store.create().id);
    expect(() => store.create()).toThrowError(
      'all 4 terminal sessions are running; close a terminal tab before opening another',
    );
    expect(store.list().map((session) => session.id).sort()).toEqual([...liveIds].sort());
    expect(store.list().every((session) => session.alive)).toBe(true);

    const exitedId = store.list()[0]!.id;
    store.write(exitedId, 'exit\n');
    await vi.waitFor(() => expect(store.list().find((session) => session.id === exitedId)?.alive).toBe(false), {
      timeout: WAIT_TIMEOUT_MS,
    });
    const created = store.create({ cols: 80, rows: 24 });
    expect(store.list()).toHaveLength(4);
    expect(store.list().some((session) => session.id === created.id)).toBe(true);
    expect(store.list().some((session) => session.id === exitedId)).toBe(false);
    expect(store.status()).toMatchObject({ sessions: 4, alive: 4, exited: 0 });
    store.closeAll();
  }, 30_000);

  it('evicts every exited session when they fill the cap', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const ids = Array.from({ length: 4 }, () => store.create({ cols: 80, rows: 24 }).id);
    for (const id of ids) store.write(id, 'exit\n');

    await vi.waitFor(() => expect(store.list().every((session) => !session.alive)).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });

    const created = store.create({ cols: 80, rows: 24 });
    expect(store.list()).toHaveLength(4);
    expect(store.list().some((session) => session.id === created.id)).toBe(true);
    expect(store.list().filter((session) => !session.alive)).toHaveLength(3);
    expect(store.status()).toMatchObject({ sessions: 4, alive: 1, exited: 3 });
    store.closeAll();
  }, 30_000);

  it('closeAll ends every session and notifies attached listeners', () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create();
    const events: TerminalEvent[] = [];
    store.attach(created.id, (event) => events.push(event));

    store.closeAll();

    expect(store.list()).toEqual([]);
    expect(events.some((event) => event.t === 'closed')).toBe(true);
  }, 30_000);

  it('keeps replay bounded after a burst larger than the scrollback cap', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    const created = store.create({ cols: 80, rows: 24 });

    let sawEnd = false;
    const live = store.attach(created.id, (event) => {
      if (event.t === 'data' && event.data.includes('END_MARK')) sawEnd = true;
    });
    expect(live).not.toBeNull();

    store.write(
      created.id,
      "head -c 250000 /dev/zero | tr '\\0' 'a'; printf '\\nEND_MARK\\n'\n",
    );
    await vi.waitFor(() => expect(sawEnd).toBe(true), { timeout: 5000 });

    const replayed = store.attach(created.id, () => {});
    expect(replayed?.buffer).toContain('END_MARK');
    expect(replayed?.buffer.length).toBeLessThanOrEqual(200_000);
    replayed?.detach();
    live?.detach();
    store.closeAll();
  }, 30_000);
});

describe('InProcessTerminal', () => {
  it('emits ready, replay, and input through an attachment', async () => {
    const terminal = new InProcessTerminal(true, tmpDir('terminal'));
    const session = await terminal.create({ cols: 80, rows: 24 });
    const events: TerminalStreamEvent[] = [];
    const attachment = await terminal.attach(session.id, (event) => events.push(event), {
      cols: 80,
      rows: 24,
    });
    expect(attachment).not.toBeNull();
    expect(events[0]).toMatchObject({ t: 'ready', session: { id: session.id } });

    attachment?.write('printf "IN_PROCESS_OK\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) => event.t === 'data' && event.data.includes('IN_PROCESS_OK'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );

    attachment?.detach();
    const replay = await terminal.attach(session.id, () => {});
    expect(replay).not.toBeNull();
    await terminal.dispose();
    expect(await terminal.list()).toEqual([]);
  }, 30_000);

  it('does not let an attach-time size override the focused attachment', async () => {
    const terminal = new InProcessTerminal(true, tmpDir('terminal'));
    const events: TerminalStreamEvent[] = [];
    const session = await terminal.create({ cols: 80, rows: 24 });
    const owner = await terminal.attach(session.id, (event) => events.push(event), {
      cols: 80,
      rows: 24,
    });
    expect(owner).not.toBeNull();
    owner?.focus(80, 24);
    await expectPtySizeWith((data) => owner?.write(data), events, 80, 24);

    const second = await terminal.attach(session.id, () => {}, { cols: 120, rows: 40 });
    expect(second).not.toBeNull();
    await expectPtySizeWith((data) => second?.write(data), events, 80, 24);

    owner?.detach();
    second?.detach();
    await terminal.dispose();
  }, 30_000);

  it('replaces a changed harness through the in-process backend', async () => {
    const terminal = new InProcessTerminal(true, tmpDir('terminal'));
    const spec: TerminalHarnessSpec = {
      key: 'request:req-in-process',
      cwd: tmpDir('harness-cwd'),
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      env: {},
      meta: {
        scope: 'request',
        requestId: 'req-in-process',
        harness: 'opencode',
        sessionId: 'ses_in_process',
        fingerprint: 'config-one',
      },
    };

    const first = await terminal.ensureHarness(spec);
    expect(first.created).toBe(true);
    const changed = await terminal.ensureHarness({
      ...spec,
      meta: { ...spec.meta, fingerprint: 'config-two' },
    });
    expect(changed.created).toBe(true);
    expect(changed.session.id).not.toBe(first.session.id);
    expect(await terminal.listHarness(spec.key)).toMatchObject([
      { id: changed.session.id, alive: true },
    ]);

    expect(await terminal.stopHarness(spec.key)).toBe(true);
    await terminal.dispose();
  }, 30_000);

  it('reports the in-process fallback as non-persistent', async () => {
    const terminal = new InProcessTerminal(true, tmpDir('terminal'));
    const status = await terminal.status();
    expect(status).toMatchObject({
      available: true,
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
    });
    expect(status).not.toHaveProperty('unavailableReason');
  });

  it('names the disabled reason for an in-process terminal that is disabled', async () => {
    const terminal = new InProcessTerminal(false, tmpDir('terminal'));
    expect(await terminal.status()).toMatchObject({
      available: false,
      persistent: false,
      unavailableReason: 'disabled',
    });
  });
});
