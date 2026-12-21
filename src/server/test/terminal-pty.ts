import type { IPty } from 'node-pty';
import type { SessionStoreOptions } from '../src/terminal/store.js';

/** A PTY whose exit is controlled by the test instead of an OS process. */
export function controlledPty(pid = 43_210): {
  pty: IPty;
  writes: string[];
  signals: Array<string | undefined>;
  exit: (exitCode?: number) => void;
} {
  const writes: string[] = [];
  const signals: Array<string | undefined> = [];
  let onExit: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  const pty = {
    pid,
    write: (data: string) => {
      writes.push(data);
    },
    kill: (signal?: string) => {
      signals.push(signal);
    },
    resize: () => {},
    onData: () => ({ dispose: () => {} }),
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
      onExit = listener;
      return { dispose: () => {} };
    },
  } as unknown as IPty;

  return {
    pty,
    writes,
    signals,
    exit: (exitCode = 0) => {
      if (!onExit) throw new Error('controlled PTY has no exit listener');
      onExit({ exitCode });
    },
  };
}

export function controlledSpawn(pty: IPty): NonNullable<SessionStoreOptions['spawn']> {
  return () => pty;
}

/** Return one controlled PTY per spawn so replacement paths can be observed. */
export function controlledSpawnQueue(ptys: IPty[]): {
  spawn: NonNullable<SessionStoreOptions['spawn']>;
  count: () => number;
} {
  let next = 0;
  return {
    spawn: () => {
      const pty = ptys[next];
      if (!pty) throw new Error(`controlledSpawnQueue exhausted after ${next} PTYs`);
      next += 1;
      return pty;
    },
    count: () => next,
  };
}
