import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort } from './free-port.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptsRoot = path.join(repoRoot, 'scripts');
const helperPath = path.join(scriptsRoot, 'e2e', 'free-port.mjs');
const drivers = [
  'screenshots.mjs',
  'e2e.mjs',
  'mcp-smoke.mjs',
  'claude-mock-smoke.mjs',
  'systemd-sandbox-probe.mjs',
];

// Every way a script could redeclare the helper, not just the current
// `export async function` form, so a `const` or reassignment copy cannot slip
// past the guard.
const FREEPORT_DECLARATION =
  /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+freePort\s*\(|(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+freePort\s*=|(?:^|\n)[ \t]*freePort\s*=/;

// The primitive a renamed copy would use: bind an ephemeral port and read it
// back. This scan is deliberately textual and conservative; the only allowed
// owner in `scripts/` is `free-port.mjs`.
const EPHEMERAL_LISTEN = /\.listen\(\s*0\s*[,)]/;

function walkScripts(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkScripts(full));
    else if (entry.isFile() && full.endsWith('.mjs') && !full.endsWith('.test.mjs')) {
      files.push(full);
    }
  }
  return files;
}

test('resolves an integer TCP port', async () => {
  const port = await freePort();

  assert.ok(Number.isInteger(port), `expected an integer port, got ${String(port)}`);
  assert.ok(port >= 1 && port <= 65535, `port ${port} is outside 1..65535`);
});

test('closes the probe before resolving', async () => {
  const port = await freePort();
  const rebound = net.createServer();

  await new Promise((resolve, reject) => {
    rebound.once('error', reject);
    rebound.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    rebound.close((error) => (error ? reject(error) : resolve()));
  });
});

test('rejects a bind failure rather than resolving 0', async (t) => {
  const bindError = Object.assign(new Error('address already in use'), { code: 'EADDRINUSE' });
  t.mock.method(net, 'createServer', () => {
    const probe = new EventEmitter();
    probe.listen = () => {
      queueMicrotask(() => probe.emit('error', bindError));
    };
    probe.address = () => null;
    return probe;
  });

  await assert.rejects(freePort(), (error) => error === bindError);
});

test('rejects a probe without a usable address instead of resolving 0', async (t) => {
  const addresses = [null, '127.0.0.1', {}, { port: 0 }, { port: 65536 }, { port: 1.5 }];
  let next = 0;
  let closed = 0;
  t.mock.method(net, 'createServer', () => {
    const probe = new EventEmitter();
    probe.listen = (_port, _host, callback) => {
      queueMicrotask(callback);
    };
    probe.address = () => addresses[next++];
    probe.close = (callback) => {
      closed += 1;
      callback();
    };
    return probe;
  });

  for (let index = 0; index < addresses.length; index += 1) {
    await assert.rejects(freePort(), /freePort: probe returned an invalid address/);
  }
  assert.equal(closed, addresses.length, 'the probe must close on the invalid-address path');
});

test('rejects a close failure after reading the port', async (t) => {
  const closeError = new Error('close failed');
  t.mock.method(net, 'createServer', () => {
    const probe = new EventEmitter();
    probe.listen = (_port, _host, callback) => {
      queueMicrotask(callback);
    };
    probe.address = () => ({ port: 4321 });
    probe.close = (callback) => callback(closeError);
    return probe;
  });

  await assert.rejects(freePort(), (error) => error === closeError);
});

test('binds port 0 on loopback by default', async (t) => {
  const createServer = net.createServer;
  const calls = [];
  t.mock.method(net, 'createServer', () => {
    const server = createServer();
    const listen = server.listen.bind(server);
    server.listen = (...args) => {
      calls.push(args);
      return listen(...args);
    };
    return server;
  });

  const port = await freePort();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 0);
  assert.equal(calls[0][1], '127.0.0.1');
  assert.equal(typeof calls[0][2], 'function');
  assert.ok(Number.isInteger(port));
});

test('no script redeclares freePort or probes an ephemeral port directly', () => {
  const scripts = walkScripts(scriptsRoot);

  const definitions = scripts
    .filter((file) => FREEPORT_DECLARATION.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file))
    .sort();
  assert.deepEqual(definitions, [path.join('scripts', 'e2e', 'free-port.mjs')]);

  const probes = scripts
    .filter((file) => file !== helperPath && EPHEMERAL_LISTEN.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file))
    .sort();
  assert.deepEqual(
    probes,
    [],
    'bind an ephemeral port only through freePort() from scripts/e2e/free-port.mjs',
  );

  for (const driver of drivers) {
    const source = readFileSync(path.join(scriptsRoot, driver), 'utf8');
    assert.match(
      source,
      /import \{ freePort \} from '\.\/e2e\/free-port\.mjs';/,
      `${driver} must import the shared freePort helper`,
    );
  }

  const helper = readFileSync(helperPath, 'utf8');
  assert.match(helper, /\.once\('error', reject\)/);
  assert.doesNotMatch(helper, /\.on\('error'/);
});

test('the guard patterns match every declaration and probe form', () => {
  const declarations = [
    'function freePort() {}',
    'async function freePort({ host }) {}',
    'export function freePort() {}',
    'export default function freePort() {}',
    'export async function freePort({ host = "127.0.0.1" } = {}) {}',
    'const freePort = async () => 1;',
    'export const freePort = async () => 1;',
    'let freePort = () => 1;',
    'var freePort = () => 1;',
    'freePort = () => 1;',
  ];
  for (const source of declarations) {
    assert.ok(FREEPORT_DECLARATION.test(source), `declaration not matched: ${source}`);
  }

  const lookalikes = [
    'function freePortGuard() {}',
    'const myFreePort = () => 1;',
    'client.freePort = 1;',
    '// freePort stays in the helper',
  ];
  for (const source of lookalikes) {
    assert.ok(!FREEPORT_DECLARATION.test(source), `lookalike matched: ${source}`);
  }

  const probes = ['probe.listen(0, host, cb)', 'probe.listen(0)', 'probe.listen(\n  0,\n)'];
  for (const source of probes) {
    assert.ok(EPHEMERAL_LISTEN.test(source), `probe form not matched: ${source}`);
  }

  const nonProbes = ['probe.listen(port, cb)', 'probe.listen(8080, cb)', 'probe.listen(0.5)'];
  for (const source of nonProbes) {
    assert.ok(!EPHEMERAL_LISTEN.test(source), `non-probe matched: ${source}`);
  }
});
