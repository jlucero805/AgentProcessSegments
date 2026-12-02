import { loadConfig } from '../config.js';
import { startTerminalDaemon } from './daemon.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const daemon = await startTerminalDaemon({
    socketPath: config.terminalSocket,
    enabled: config.terminalEnabled,
    cwd: config.terminalCwd,
  });
  console.log(`terminal daemon listening on ${daemon.socketPath}`);

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await daemon.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((error: unknown) => {
  console.error(`terminal daemon failed: ${String(error)}`);
  process.exit(1);
});
