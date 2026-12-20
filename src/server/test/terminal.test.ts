import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IPty } from 'node-pty';
import { describe, expect, it, vi } from 'vitest';
import { tmpDir } from './tmp.js';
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
let fakePid = 50_000;

type SpawnPty = NonNullable<ConstructorParameters<typeof SessionStore>[2]>;

/** A node-pty stand-in with controllable writes, signals, and exit delivery. */
class FakePty implements IPty {
  readonly cols = 80;
  readonly rows = 24;
  readonly process = 'node';
  handleFlowControl = false;
  readonly writes: string[] = [];
  readonly signals: string[] = [];
  private dataListener: ((data: string) => void) | null = null;
  private exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  constructor(readonly pid: number) {}

  readonly onData = (listener: (data: string) => void) => {
    this.dataListener = listener;
    return {
      dispose: () => {
        if (this.dataListener === listener) this.dataListener = null;
      },
    };
  };

  readonly onExit = (listener: (event: { exitCode: number; signal?: number }) => void) => {
    this.exitListener = listener;
    return {
      dispose: () => {
        if (this.exitListener === listener) this.exitListener = null;
      },
    };
  };

  resize(): void {}
  clear(): void {}
  pause(): void {}
  resume(): void {}

  write(data: string | Buffer): void {
    this.writes.push(String(data));
  }

  kill(signal?: string): void {
    this.signals.push(signal ?? 'SIGHUP');
  }

  exit(exitCode = 0): void {
    this.exitListener?.({ exitCode });
  }
}

function fakeSpawner(created: FakePty[]): SpawnPty {
  return (() => {
    fakePid += 1;
    const pty = new FakePty(fakePid);
    created.push(pty);
    return pty;
  }) as unknown as SpawnPty;
}

function harnessSpec(
  cwd: string,
  index: number,
  overrides: Partial<Pick<TerminalHarnessSpec, 'args' | 'env'>> = {},
): TerminalHarnessSpec {
  return {
    key: `request:r${index}`,
    cwd,
    command: process.execPath,
    args: overrides.args ?? ['-e', 'setInterval(() => {}, 1000);'],
    env: overrides.env ?? {},
    meta: {
      scope: 'request',
      requestId: `r${index}`,
      harness: 'opencode',
      sessionId: `ses_${index}`,
      fingerprint: `config-${index}`,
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

  it('waits for an evicted capped harness to exit before spawning its replacement', async () => {
    const cwd = tmpDir('harness-cap-real');
    const store = new SessionStore(true, cwd);
    const attachments: SessionAttachment[] = [];
    const marker = path.join(tmpDir('harness-order'), 'order.txt');
    const ready = path.join(tmpDir('harness-ready'), 'ready.txt');
    try {
      const victim = await store.ensureHarness(
        harnessSpec(cwd, 0, {
          args: [
            '-e',
            [
              "const fs = require('node:fs');",
              "process.on('SIGINT', () => {});",
              "process.on('SIGTERM', () => {});",
              "fs.writeFileSync(process.env.APS_READY_FILE, 'ready');",
              'setInterval(() => {}, 1000);',
            ].join(' '),
          ],
          env: { APS_READY_FILE: ready },
        }),
      );
      for (let index = 1; index < 4; index += 1) {
        const ensured = await store.ensureHarness(harnessSpec(cwd, index));
        const attachment = store.attach(ensured.session.id, () => {});
        if (attachment) attachments.push(attachment);
      }
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: WAIT_TIMEOUT_MS });

      const replacement = await store.ensureHarness(
        harnessSpec(cwd, 4, {
          args: [
            '-e',
            [
              "const fs = require('node:fs');",
              'let gone = false;',
              'try { process.kill(Number(process.env.APS_VICTIM_PID), 0); }',
              "catch (error) { gone = Boolean(error && error.code === 'ESRCH'); }",
              "fs.writeFileSync(process.env.APS_ORDER_FILE, gone ? 'gone' : 'alive');",
              'setInterval(() => {}, 1000);',
            ].join(' '),
          ],
          env: {
            APS_VICTIM_PID: String(victim.session.pid),
            APS_ORDER_FILE: marker,
          },
        }),
      );

      expect(replacement.created).toBe(true);
      await expectProcessGone(victim.session.pid);
      await vi.waitFor(
        () => {
          expect(existsSync(marker)).toBe(true);
          expect(readFileSync(marker, 'utf8')).toBe('gone');
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
    } finally {
      for (const attachment of attachments) attachment.detach();
      store.closeAll();
    }
  }, PROCESS_GONE_TIMEOUT_MS + 15_000);

  it('escalates cap eviction and spawns only after the victim reports exit', async () => {
    vi.useFakeTimers();
    const attachments: SessionAttachment[] = [];
    try {
      const cwd = tmpDir('harness-cap-fake');
      const created: FakePty[] = [];
      const store = new SessionStore(true, cwd, fakeSpawner(created));
      for (let index = 0; index < 4; index += 1) {
        const ensured = await store.ensureHarness(harnessSpec(cwd, index));
        if (index > 0) {
          const attachment = store.attach(ensured.session.id, () => {});
          if (attachment) attachments.push(attachment);
        }
      }

      const victimPty = created[0]!;
      const replacementPromise = store.ensureHarness(harnessSpec(cwd, 4));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(created).toHaveLength(4);
      expect(victimPty.writes).toContain('\x03');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(victimPty.signals).toEqual(['SIGTERM']);
      expect(created).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(victimPty.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(created).toHaveLength(4);

      victimPty.exit(0);
      await vi.advanceTimersByTimeAsync(25);
      const replacement = await replacementPromise;
      expect(replacement.created).toBe(true);
      expect(created).toHaveLength(5);
      expect(store.listHarness('request:r0')).toEqual([]);
      expect(store.listHarness('request:r4')).toHaveLength(1);
      store.closeAll();
    } finally {
      for (const attachment of attachments) attachment.detach();
      vi.useRealTimers();
    }
  }, 30_000);

  it('fails cap eviction without spawning when the victim never reports exit', async () => {
    vi.useFakeTimers();
    const attachments: SessionAttachment[] = [];
    try {
      const cwd = tmpDir('harness-cap-timeout');
      const created: FakePty[] = [];
      const store = new SessionStore(true, cwd, fakeSpawner(created));
      for (let index = 0; index < 4; index += 1) {
        const ensured = await store.ensureHarness(harnessSpec(cwd, index));
        if (index > 0) {
          const attachment = store.attach(ensured.session.id, () => {});
          if (attachment) attachments.push(attachment);
        }
      }

      const victimPty = created[0]!;
      const outcome = store.ensureHarness(harnessSpec(cwd, 4)).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(3_500);
      const error = await outcome;
      expect(error).toBeInstanceOf(TerminalError);
      expect((error as Error).message).toContain('did not exit after SIGKILL');
      expect(created).toHaveLength(4);
      expect(store.listHarness('request:r0')).toHaveLength(1);
      expect(store.listHarness('request:r0')[0]?.alive).toBe(true);

      const retry = store.ensureHarness(harnessSpec(cwd, 4));
      victimPty.exit(0);
      await vi.advanceTimersByTimeAsync(25);
      const replacement = await retry;
      expect(replacement.created).toBe(true);
      expect(created).toHaveLength(5);
      expect(store.listHarness('request:r4')).toHaveLength(1);
      store.closeAll();
    } finally {
      for (const attachment of attachments) attachment.detach();
      vi.useRealTimers();
    }
  }, 30_000);

  it('evicts the oldest exited capped harness immediately without escalation', async () => {
    const cwd = tmpDir('harness-cap-exited');
    const created: FakePty[] = [];
    const store = new SessionStore(true, cwd, fakeSpawner(created));
    for (let index = 0; index < 4; index += 1) await store.ensureHarness(harnessSpec(cwd, index));
    created[0]!.exit(0);
    created[1]!.exit(0);

    const replacement = await store.ensureHarness(harnessSpec(cwd, 4));
    expect(replacement.created).toBe(true);
    expect(created).toHaveLength(5);
    expect(store.listHarness('request:r0')).toEqual([]);
    expect(store.listHarness('request:r1')).toHaveLength(1);
    expect(created[0]!.writes).not.toContain('\x03');
    expect(created[0]!.signals.filter((signal) => signal === 'SIGTERM' || signal === 'SIGKILL')).toEqual(
      [],
    );
    store.closeAll();
  }, 30_000);

  it('keeps the all-attached harness cap error without signaling a session', async () => {
    const cwd = tmpDir('harness-cap-attached');
    const created: FakePty[] = [];
    const attachments: SessionAttachment[] = [];
    const store = new SessionStore(true, cwd, fakeSpawner(created));
    try {
      for (let index = 0; index < 4; index += 1) {
        const ensured = await store.ensureHarness(harnessSpec(cwd, index));
        const attachment = store.attach(ensured.session.id, () => {});
        if (attachment) attachments.push(attachment);
      }

      await expect(store.ensureHarness(harnessSpec(cwd, 4))).rejects.toThrow(
        'all 4 request terminals are running; close one before opening another',
      );
      expect(store.listHarness()).toHaveLength(4);
      for (const pty of created) {
        expect(pty.writes).toEqual([]);
        expect(pty.signals).toEqual([]);
      }
    } finally {
      for (const attachment of attachments) attachment.detach();
      store.closeAll();
    }
  }, 30_000);

  it('coalesces concurrent ensures for the same harness key', async () => {
    const cwd = tmpDir('harness-concurrent-key');
    const created: FakePty[] = [];
    const store = new SessionStore(true, cwd, fakeSpawner(created));
    const [first, second] = await Promise.all([
      store.ensureHarness(harnessSpec(cwd, 0)),
      store.ensureHarness(harnessSpec(cwd, 0)),
    ]);
    expect(created).toHaveLength(1);
    expect(first.session.id).toBe(second.session.id);
    expect(first.created || second.created).toBe(true);
    expect(store.listHarness('request:r0')).toHaveLength(1);
    store.closeAll();
  }, 30_000);

  it('claims distinct victims for concurrent cap evictions', async () => {
    vi.useFakeTimers();
    const attachments: SessionAttachment[] = [];
    try {
      const cwd = tmpDir('harness-concurrent-cap');
      const created: FakePty[] = [];
      const store = new SessionStore(true, cwd, fakeSpawner(created));
      const originalIds: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        const ensured = await store.ensureHarness(harnessSpec(cwd, index));
        originalIds.push(ensured.session.id);
        if (index >= 2) {
          const attachment = store.attach(ensured.session.id, () => {});
          if (attachment) attachments.push(attachment);
        }
      }

      const first = store.ensureHarness(harnessSpec(cwd, 4));
      const second = store.ensureHarness(harnessSpec(cwd, 5));
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveLength(4);
      expect(created[0]!.writes).toContain('\x03');
      expect(created[1]!.writes).toContain('\x03');

      created[0]!.exit(0);
      created[1]!.exit(0);
      await vi.advanceTimersByTimeAsync(25);
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.created).toBe(true);
      expect(secondResult.created).toBe(true);
      expect(created).toHaveLength(6);
      expect(store.listHarness()).toHaveLength(4);
      expect(store.listHarness().every((session) => session.alive)).toBe(true);
      expect(store.listHarness().some((session) => session.id === originalIds[0])).toBe(false);
      expect(store.listHarness().some((session) => session.id === originalIds[1])).toBe(false);
      expect(firstResult.session.id).not.toBe(secondResult.session.id);
      store.closeAll();
    } finally {
      for (const attachment of attachments) attachment.detach();
      vi.useRealTimers();
    }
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
