import { tmpDir } from './tmp.js';
import { describe, expect, it, vi } from 'vitest';
import { InProcessTerminal } from '../src/terminal/in-process.js';
import { SessionStore, TerminalError } from '../src/terminal/store.js';
import type { TerminalStreamEvent } from '../src/terminal/types.js';

// A PTY spends an unpredictable amount of time starting and exiting under load; waits are
// bounded but generous so a slow host passes and a regression still fails inside the
// default test timeout.
const WAIT_TIMEOUT_MS = 2000;

describe('SessionStore', () => {
  it('reports availability, lists sessions, and refuses to create when disabled', () => {
    const store = new SessionStore(false, tmpDir('terminal'));
    expect(store.status().available).toBe(false);
    expect(store.list()).toEqual([]);
    expect(() => store.create()).toThrowError(TerminalError);
  });

  it('keeps a shell alive across detach/attach and replays scrollback', async () => {
    const cwd = tmpDir('terminal');
    const store = new SessionStore(true, cwd);
    const created = store.create({ cols: 80, rows: 24 });
    expect(store.list()).toHaveLength(1);
    expect(created.cwd).toBe(cwd);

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
    expect(store.close(created.id)).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it('caps live sessions and evicts the oldest exited session at the limit', async () => {
    const store = new SessionStore(true, tmpDir('terminal'));
    for (let index = 0; index < 4; index += 1) store.create();
    expect(() => store.create()).toThrowError(/too many terminals/);

    store.write(store.list()[0]!.id, 'exit\n');
    await vi.waitFor(() => expect(store.list()[0]?.alive).toBe(false), {
      timeout: WAIT_TIMEOUT_MS,
    });
    const created = store.create();
    expect(store.list()).toHaveLength(4);
    expect(store.list().some((session) => session.id === created.id)).toBe(true);
    store.closeAll();
  });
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
    expect(replay).toBeDefined();
    await terminal.dispose();
    expect(await terminal.list()).toEqual([]);
  });

  it('reports the in-process fallback as non-persistent', async () => {
    const terminal = new InProcessTerminal(true, tmpDir('terminal'));
    expect(await terminal.status()).toMatchObject({
      available: true,
      persistent: false,
    });
  });
});
