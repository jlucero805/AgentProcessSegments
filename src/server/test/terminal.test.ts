import { tmpDir } from './tmp.js';
import { describe, expect, it, vi } from 'vitest';
import { TerminalError, TerminalService } from '../src/terminal/service.js';
import type { TerminalEvent } from '../src/terminal/types.js';

// A PTY spends an unpredictable amount of time starting and exiting under load; waits are
// bounded but generous so a slow host passes and a regression still fails inside the
// default test timeout.
const WAIT_TIMEOUT_MS = 2000;

describe('TerminalService', () => {
  it('reports availability, lists sessions, and refuses to create when disabled', () => {
    const service = new TerminalService(false, tmpDir('terminal'));
    expect(service.status().available).toBe(false);
    expect(service.list()).toEqual([]);
    expect(() => service.create()).toThrowError(TerminalError);
  });

  it('ensures one session and reuses it across opens', () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const first = service.ensure({ cols: 80, rows: 24 });
    expect(first.created).toBe(true);
    expect(first.sessions).toHaveLength(1);
    expect(first.sessions[0]?.id).toBe(first.session.id);

    const second = service.ensure();
    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    expect(second.sessions).toHaveLength(1);
    service.closeAll();
  });

  it('reuses the newest live session, then the newest exited one', async () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const older = service.create();
    const newer = service.create();
    service.write(newer.id, 'exit\n');
    await vi.waitFor(
      () => expect(service.list().find((session) => session.id === newer.id)?.alive).toBe(false),
      { timeout: WAIT_TIMEOUT_MS },
    );

    const live = service.ensure();
    expect(live.created).toBe(false);
    expect(live.session.id).toBe(older.id);

    service.write(older.id, 'exit\n');
    await vi.waitFor(() => expect(service.list().every((session) => !session.alive)).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });

    const dead = service.ensure();
    expect(dead.created).toBe(false);
    expect(dead.session.id).toBe(newer.id);
    expect(dead.sessions).toHaveLength(2);
    service.closeAll();
  });

  it('reuses a session instead of refusing at the cap', () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const ids = Array.from({ length: 4 }, () => service.create().id);
    const ensured = service.ensure();
    expect(ensured.created).toBe(false);
    expect(ids).toContain(ensured.session.id);
    expect(service.list()).toHaveLength(4);
    service.closeAll();
  });

  it('closes only a session with no attached listener', () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const created = service.create();
    const attachment = service.attach(created.id, () => {});
    expect(attachment).not.toBeNull();

    expect(service.closeIfUnattached(created.id)).toBe('attached');
    expect(service.list()).toHaveLength(1);

    attachment?.detach();
    expect(service.closeIfUnattached(created.id)).toBe('closed');
    expect(service.list()).toEqual([]);
    expect(service.closeIfUnattached('ghost')).toBe('missing');
  });

  it('refuses to ensure when the terminal is disabled', () => {
    const service = new TerminalService(false, tmpDir('terminal'));
    expect(() => service.ensure()).toThrowError(TerminalError);
    expect(service.list()).toEqual([]);
  });

  it('keeps a shell alive across detach/attach and replays scrollback', async () => {
    const cwd = tmpDir('terminal');
    const service = new TerminalService(true, cwd);
    const created = service.create({ cols: 80, rows: 24 });
    expect(service.list()).toHaveLength(1);
    expect(created.cwd).toBe(cwd);

    const firstEvents: TerminalEvent[] = [];
    const first = service.attach(created.id, (event) => firstEvents.push(event));
    expect(first).not.toBeNull();
    service.write(created.id, 'printf "TERMINAL_OK\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          firstEvents.some((event) => event.t === 'data' && event.data.includes('TERMINAL_OK')),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    first?.detach();

    const secondEvents: TerminalEvent[] = [];
    const second = service.attach(created.id, (event) => secondEvents.push(event));
    expect(second?.buffer).toContain('TERMINAL_OK');
    expect(second?.session.alive).toBe(true);
    second?.detach();

    // Attach before writing so a fast exit cannot land before a listener exists.
    const exitEvents: TerminalEvent[] = [];
    service.attach(created.id, (event) => exitEvents.push(event));
    service.write(created.id, 'exit\n');
    await vi.waitFor(() => expect(exitEvents.some((event) => event.t === 'exit')).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });
    expect(service.list()[0]?.alive).toBe(false);
    expect(service.list()[0]?.exitCode).not.toBeNull();
    expect(service.close(created.id)).toBe(true);
    expect(service.list()).toEqual([]);
  });

  it('caps the number of visible sessions when every shell is alive', () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    for (let index = 0; index < 4; index += 1) service.create();
    expect(() => service.create()).toThrowError(/too many terminals/);
    service.closeAll();
  });

  it('evicts exited sessions before refusing a new terminal', async () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const ids = Array.from({ length: 4 }, () => service.create({ cols: 80, rows: 24 }).id);
    for (const id of ids) service.write(id, 'exit\n');

    await vi.waitFor(() => expect(service.list().every((session) => !session.alive)).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });

    const created = service.create({ cols: 80, rows: 24 });
    expect(service.list()).toHaveLength(4);
    expect(service.list().some((session) => session.id === created.id)).toBe(true);
    expect(service.list().filter((session) => !session.alive)).toHaveLength(3);
    service.closeAll();
  });

  it('closeAll ends every session and notifies attached listeners', () => {
    const service = new TerminalService(true, tmpDir('terminal'));
    const created = service.create();
    const events: TerminalEvent[] = [];
    service.attach(created.id, (event) => events.push(event));

    service.closeAll();

    expect(service.list()).toEqual([]);
    expect(events.some((event) => event.t === 'closed')).toBe(true);
  });
});
