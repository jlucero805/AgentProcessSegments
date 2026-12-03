import { resolveAuthToken } from '../../auth/client-token.js';
import type { Config } from '../../config.js';
import type { HarnessId } from '../../domain/harness.js';
import type { ErrorSink } from '../../logging/errors.js';
import type { AgentHarness, HarnessRegistry } from '../harness.js';
import { ClaudeHarness } from './claude.js';
import { OpencodeHarness } from './opencode.js';

/**
 * Builds and caches one adapter per harness named by the config.
 *
 * `authToken` is for the server wiring and tests. When omitted, the harnesses
 * resolve the operator token from the environment or `<dataDir>/auth-token`;
 * a missing token leaves the header off so `APS_AUTH=off` keeps working.
 */
export function createHarnessRegistry(
  config: Config,
  errors?: ErrorSink,
  authToken?: string | null,
): HarnessRegistry {
  const token =
    authToken === undefined
      ? (resolveAuthToken({ dataDir: config.dataDir })?.token ?? null)
      : authToken;
  const adapters: Record<HarnessId, AgentHarness> = {
    claude: new ClaudeHarness(
      config.harnessBins.claude,
      config.brainUrl,
      undefined,
      errors,
      token,
      config.dataDir,
    ),
    opencode: new OpencodeHarness(
      config.harnessBins.opencode,
      config.brainUrl,
      undefined,
      undefined,
      errors,
      token,
      config.dataDir,
    ),
  };
  return {
    defaultId: config.harness,
    get: (id) => adapters[id],
  };
}
