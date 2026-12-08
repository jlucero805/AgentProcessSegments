import { SessionStore } from './store.js';
import type {
  TerminalAttachment,
  TerminalBackend,
  TerminalEnsureResult,
  TerminalHarnessSpec,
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
    return { ...this.store.status(), persistent: false };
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

  async ensureHarness(spec: TerminalHarnessSpec): Promise<TerminalEnsureResult> {
    return this.store.ensureHarness(spec);
  }

  async listHarness(key?: string): Promise<TerminalSessionInfo[]> {
    return this.store.listHarness(key);
  }

  async stopHarness(key: string): Promise<boolean> {
    return this.store.stopHarness(key);
  }

  async attach(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
    options: TerminalOpenOptions = {},
  ): Promise<TerminalAttachment | null> {
    const attachment = this.store.attach(id, listener);
    if (!attachment) return null;

    if (options.cols !== undefined || options.rows !== undefined) {
      attachment.resize(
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
      focus: attachment.focus,
      resize: attachment.resize,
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
