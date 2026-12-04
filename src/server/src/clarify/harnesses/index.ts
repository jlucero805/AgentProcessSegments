import type { Config } from '../../config.js';
import type { HarnessId } from '../../domain/harness.js';
import type { ErrorSink } from '../../logging/errors.js';
import type { AgentHarness, HarnessRegistry } from '../harness.js';
import { ClaudeHarness } from './claude.js';
import { OpencodeHarness } from './opencode.js';

/**
 * Builds and caches one adapter per harness named by the config.
 *
 * Authentication belongs to each harness CLI; the orchestration layer passes no
 * operator credential to the agent or its bundled MCP child.
 */
export function createHarnessRegistry(
  config: Config,
  errors?: ErrorSink,
): HarnessRegistry {
  const adapters: Record<HarnessId, AgentHarness> = {
    claude: new ClaudeHarness(
      config.harnessBins.claude,
      config.brainUrl,
      undefined,
      errors,
      config.dataDir,
    ),
    opencode: new OpencodeHarness(
      config.harnessBins.opencode,
      config.brainUrl,
      undefined,
      undefined,
      errors,
      config.dataDir,
    ),
  };
  return {
    defaultId: config.harness,
    get: (id) => adapters[id],
  };
}
