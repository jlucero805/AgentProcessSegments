import type { Config } from '../config.js';
import type { ErrorSink } from '../logging/errors.js';
import { DaemonTerminal } from './client.js';
import { InProcessTerminal } from './in-process.js';
import type { TerminalBackend } from './types.js';

export { TerminalError } from './store.js';
export { TerminalUnavailableError } from './client.js';
export type {
  TerminalAttachment,
  TerminalBackend,
  TerminalEnsureResult,
  TerminalEvent,
  TerminalOpenOptions,
  TerminalSessionInfo,
  TerminalStatus,
  TerminalStreamEvent,
} from './types.js';

/**
 * Select the runtime backend. When the terminal is enabled, the default is the
 * detached daemon; APS_TERMINAL_DAEMON=0 is the explicit in-process escape hatch.
 */
export function createTerminalBackend(
  config: Config,
  errors?: ErrorSink,
): TerminalBackend {
  if (config.terminalEnabled && config.terminalDaemon) {
    return new DaemonTerminal({
      socketPath: config.terminalSocket,
      cwd: config.terminalCwd,
      enabled: true,
      errors,
    });
  }
  return new InProcessTerminal(config.terminalEnabled, config.terminalCwd);
}
