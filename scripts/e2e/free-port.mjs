// Port allocation is a resource handoff: bind port 0, read the assigned port,
// then close the probe before the caller gives that number to a child. Resolve
// only from the close callback so the probe is never still holding the port.
import net from 'node:net';

/**
 * Resolve a free TCP port on the loopback interface.
 *
 * @param {{ host?: string }} [options]
 * @returns {Promise<number>}
 */
export async function freePort({ host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : Number.NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        const error = new Error(
          `freePort: probe returned an invalid address: ${JSON.stringify(address)}`,
        );
        probe.close(() => reject(error));
        return;
      }
      probe.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}
