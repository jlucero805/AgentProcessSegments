import { SessionStore } from './store.js';
import type {
  TerminalAttachment,
  TerminalBackend,
  TerminalEnsureResult,
  TerminalOpenOptions,
  TerminalSessionInfo,
  TerminalStatus,
  TerminalStreamEvent,
} from './types.js';

/**
 * The legacy backend: PTYs live in the brain process. Used by tests and by the
 * explicit APS_TERMINAL_DAEMON=0 escape hatch, never as a silent daemon fallback.
 */
export class InProcessTerminal implements TerminalBackend {
  private readonly store: SessionStore;

  constructor(enabled: boolean, cwd: string) {
    this.store = new SessionStore(enabled, cwd);
  }

  async status(): Promise<TerminalStatus> {
    const status = this.store.status();
    return {
      ...status,
      persistent: false,
      ...(status.available ? {} : { unavailableReason: 'disabled' as const }),
    };
  }

  async list(): Promise<TerminalSessionInfo[]> {
    return this.store.list();
  }

  async create(options: TerminalOpenOptions = {}): Promise<TerminalSessionInfo> {
    return this.store.create(options);
  }

  async ensure(options: TerminalOpenOptions = {}): Promise<TerminalEnsureResult> {
    return this.store.ensure(options);
  }

  async attach(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
    options: TerminalOpenOptions = {},
  ): Promise<TerminalAttachment | null> {
    const attachment = this.store.attach(id, listener);
    if (!attachment) return null;

    if (options.cols !== undefined || options.rows !== undefined) {
      this.store.resize(
        id,
        options.cols ?? 100,
        options.rows ?? 30,
      );
    }

    const deliver = (event: TerminalStreamEvent): void => {
      try {
        listener(event);
      } catch {
        // A broken client must not take down the PTY or other clients.
      }
    };

    deliver({ t: 'ready', session: attachment.session });
    if (attachment.buffer !== '') deliver({ t: 'buffer', data: attachment.buffer });
    if (!attachment.session.alive) {
      deliver({ t: 'exit', code: attachment.session.exitCode });
    }

    return {
      write: (data) => this.store.write(id, data),
      resize: (cols, rows) => this.store.resize(id, cols, rows),
      detach: attachment.detach,
    };
  }

  async close(id: string): Promise<boolean> {
    return this.store.close(id);
  }

  async closeIfUnattached(id: string): Promise<'closed' | 'attached' | 'missing'> {
    return this.store.closeIfUnattached(id);
  }

  async dispose(): Promise<void> {
    this.store.closeAll();
  }
}
