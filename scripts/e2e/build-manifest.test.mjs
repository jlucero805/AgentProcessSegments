import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILD_TARGETS, checkBuildFreshness, hashContent } from './build-freshness.mjs';
import { writeBuildManifest } from './build-manifest.mjs';

const SCRIPT = fileURLToPath(new URL('./build-manifest.mjs', import.meta.url));
const WEB = BUILD_TARGETS.find((target) => target.name === 'web');
const SERVER = BUILD_TARGETS.find((target) => target.name === 'server');

const FILES = Object.freeze({
  'package.json': '{"name":"fixture"}\n',
  'package-lock.json': '{"lockfileVersion":3}\n',
  'tsconfig.base.json': '{"compilerOptions":{}}\n',
  'src/web/dist/index.html': '<html></html>\n',
  'src/web/index.html': '<html></html>\n',
  'src/web/package.json': '{"name":"web"}\n',
  'src/web/vite.config.ts': 'export default {};\n',
  'src/web/tailwind.config.js': 'export default {};\n',
  'src/web/postcss.config.js': 'export default {};\n',
  'src/web/tsconfig.json': '{}\n',
  'src/web/tsconfig.node.json': '{}\n',
  'src/web/src/App.tsx': 'export const App = 1;\n',
  'src/web/public/fonts/InterVariable.woff2': 'wOF2-fixture\n',
  'src/web/src/main.tsx': 'export const main = 1;\n',
  'src/server/dist/app.js': 'console.log("app");\n',
  'src/server/package.json': '{"name":"server"}\n',
  'src/server/tsconfig.json': '{}\n',
  'src/server/src/app.ts': 'export const app = 1;\n',
});

function makeRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aps-build-manifest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(FILES)) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function writeRepoFile(root, relative, content) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

test('the writer stamps both targets and the checker accepts them', (t) => {
  const root = makeRepo(t);

  writeBuildManifest({ root, target: 'web' });
  writeBuildManifest({ root, target: 'server' });

  const web = JSON.parse(readFileSync(path.join(root, WEB.manifest), 'utf8'));
  assert.deepEqual(Object.keys(web).sort(), ['algorithm', 'inputs', 'target', 'version']);
  assert.equal(web.version, 1);
  assert.equal(web.target, 'web');
  assert.equal(web.algorithm, 'sha256');
  assert.equal(web.inputs['src/web/src/App.tsx'], hashContent(Buffer.from(FILES['src/web/src/App.tsx'])));

  const keys = Object.keys(web.inputs);
  assert.deepEqual(keys, [...keys].sort());
  assert.ok(keys.every((key) => !key.includes('\\')), 'manifest keys must use POSIX separators');
  assert.ok(!Object.hasOwn(web.inputs, 'src/web/src/App.test.tsx'));
  assert.equal(
    web.inputs['src/web/public/fonts/InterVariable.woff2'],
    hashContent(Buffer.from(FILES['src/web/public/fonts/InterVariable.woff2'])),
    'the bundled font is a web build input',
  );
  assert.deepEqual(checkBuildFreshness({ root }), { ok: true });
});

test('rewriting an unchanged tree produces identical manifest bytes', (t) => {
  const root = makeRepo(t);
  const manifestPath = writeBuildManifest({ root, target: SERVER });
  const first = readFileSync(manifestPath);
  writeBuildManifest({ root, target: SERVER });
  assert.deepEqual(readFileSync(manifestPath), first);
});

test('a changed source is reported by name and rewritten as fresh', (t) => {
  const root = makeRepo(t);
  writeBuildManifest({ root, target: 'web' });
  writeBuildManifest({ root, target: 'server' });

  writeRepoFile(root, 'src/web/src/App.tsx', 'export const App = 2;\n');
  assert.deepEqual(checkBuildFreshness({ root }), {
    ok: false,
    problems: ['web: src/web/src/App.tsx changed since the last build'],
  });

  writeBuildManifest({ root, target: 'web' });
  assert.deepEqual(checkBuildFreshness({ root }), { ok: true });
});

test('the CLI rejects a missing or unknown target', () => {
  for (const args of [[], ['worker']]) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: node scripts\/e2e\/build-manifest\.mjs <web\|server>/);
  }
});
