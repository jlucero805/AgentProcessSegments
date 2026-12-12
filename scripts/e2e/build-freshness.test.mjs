import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  BUILD_TARGETS,
  checkBuildFreshness,
  hashContent,
} from './build-freshness.mjs';
import { createBuildManifest } from './build-manifest.mjs';

const ROOT = '/repo';
const WEB = BUILD_TARGETS.find((target) => target.name === 'web');
const SERVER = BUILD_TARGETS.find((target) => target.name === 'server');

function baseFiles() {
  return {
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
    'src/web/src/App.test.tsx': 'test("app", () => {});\n',
    'src/server/dist/app.js': 'console.log("app");\n',
    'src/server/package.json': '{"name":"server"}\n',
    'src/server/tsconfig.json': '{}\n',
    'src/server/src/app.ts': 'export const app = 1;\n',
  };
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function enoent(file) {
  return Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
}

/** A fake filesystem keyed by root-relative path and holding file contents. */
function fakeFs(files) {
  const stat = (file) => {
    const name = relative(file);
    if (!Object.hasOwn(files, name)) throw enoent(file);
    return { mtimeMs: 0 };
  };
  const walk = (dir) => {
    const prefix = `${relative(dir)}/`;
    const found = Object.keys(files).filter((file) => file.startsWith(prefix));
    if (found.length === 0) throw enoent(dir);
    return found.map((file) => path.join(ROOT, file));
  };
  const readFile = (file) => {
    const name = relative(file);
    if (!Object.hasOwn(files, name)) throw enoent(file);
    return Buffer.from(files[name]);
  };
  return { stat, walk, readFile };
}

/** Return a fixture whose manifests match its current contents. */
function freshFiles() {
  const files = baseFiles();
  for (const target of BUILD_TARGETS) {
    const manifest = createBuildManifest({ root: ROOT, target, ...fakeFs(files) });
    files[target.manifest] = `${JSON.stringify(manifest, null, 2)}\n`;
  }
  return files;
}

/** Keep the original manifests while changing the working tree. */
function staleFiles(overrides = {}) {
  return { ...freshFiles(), ...overrides };
}

function check(files) {
  return checkBuildFreshness({ root: ROOT, ...fakeFs(files) });
}

function manifestOf(files, target) {
  return JSON.parse(files[target.manifest]);
}

test('build freshness reports a fresh web and server tree', () => {
  assert.deepEqual(check(freshFiles()), { ok: true });
});

test('a changed web source with the same mtime is reported', () => {
  assert.deepEqual(check(staleFiles({ 'src/web/src/App.tsx': 'export const App = 2;\n' })), {
    ok: false,
    problems: ['web: src/web/src/App.tsx changed since the last build'],
  });
});

test('a changed public/ asset (the bundled font) makes the web build stale', () => {
  assert.deepEqual(
    check(staleFiles({ 'src/web/public/fonts/InterVariable.woff2': 'wOF2-replaced\n' })),
    {
      ok: false,
      problems: ['web: src/web/public/fonts/InterVariable.woff2 changed since the last build'],
    },
  );
});

test('a changed server source with the same mtime is reported', () => {
  assert.deepEqual(check(staleFiles({ 'src/server/src/app.ts': 'export const app = 2;\n' })), {
    ok: false,
    problems: ['server: src/server/src/app.ts changed since the last build'],
  });
});

test('both stale builds are reported in target order', () => {
  assert.deepEqual(
    check(
      staleFiles({
        'src/web/src/App.tsx': 'export const App = 2;\n',
        'src/server/src/app.ts': 'export const app = 2;\n',
      }),
    ),
    {
      ok: false,
      problems: [
        'web: src/web/src/App.tsx changed since the last build',
        'server: src/server/src/app.ts changed since the last build',
      ],
    },
  );
});

test('an added web input is reported', () => {
  assert.deepEqual(check(staleFiles({ 'src/web/src/New.tsx': 'export const New = 1;\n' })), {
    ok: false,
    problems: ['web: src/web/src/New.tsx was added since the last build'],
  });
});

test('a removed web input is reported without treating the directory as missing', () => {
  const files = staleFiles();
  delete files['src/web/src/App.tsx'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['web: src/web/src/App.tsx was removed since the last build'],
  });
});

test('a missing web artifact is reported', () => {
  const files = freshFiles();
  delete files['src/web/dist/index.html'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['web: src/web/dist/index.html is missing'],
  });
});

test('a missing server artifact is reported', () => {
  const files = freshFiles();
  delete files['src/server/dist/app.js'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['server: src/server/dist/app.js is missing'],
  });
});

test('a missing manifest is reported', () => {
  const files = freshFiles();
  delete files[WEB.manifest];
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`web: ${WEB.manifest} is missing`],
  });
});

test('a malformed manifest is reported as corrupt', () => {
  assert.deepEqual(check(staleFiles({ [WEB.manifest]: '{' })), {
    ok: false,
    problems: [`web: ${WEB.manifest} is corrupt (is not valid JSON)`],
  });
});

test('an unsupported manifest version is reported as corrupt', () => {
  const files = freshFiles();
  const manifest = manifestOf(files, WEB);
  manifest.version = 2;
  files[WEB.manifest] = JSON.stringify(manifest);
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`web: ${WEB.manifest} is corrupt (has unsupported version 2)`],
  });
});

test('a manifest for the other target is reported as corrupt', () => {
  const files = freshFiles();
  const manifest = manifestOf(files, WEB);
  manifest.target = 'server';
  files[WEB.manifest] = JSON.stringify(manifest);
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`web: ${WEB.manifest} is corrupt (is for target server, not web)`],
  });
});

test('an unsupported manifest algorithm is reported as corrupt', () => {
  const files = freshFiles();
  const manifest = manifestOf(files, SERVER);
  manifest.algorithm = 'sha1';
  files[SERVER.manifest] = JSON.stringify(manifest);
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`server: ${SERVER.manifest} is corrupt (uses sha1, not sha256)`],
  });
});

test('an unsafe manifest path is reported as corrupt', () => {
  const files = freshFiles();
  const manifest = manifestOf(files, WEB);
  manifest.inputs['../escape'] = '0'.repeat(64);
  files[WEB.manifest] = JSON.stringify(manifest);
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`web: ${WEB.manifest} is corrupt (has an unsafe input path: ../escape)`],
  });
});

test('an invalid digest is reported as corrupt', () => {
  const files = freshFiles();
  const manifest = manifestOf(files, WEB);
  manifest.inputs['src/web/src/App.tsx'] = 'not-a-digest';
  files[WEB.manifest] = JSON.stringify(manifest);
  assert.deepEqual(check(files), {
    ok: false,
    problems: [`web: ${WEB.manifest} is corrupt (has an invalid digest for src/web/src/App.tsx)`],
  });
});

test('a changed web test file does not make the build stale', () => {
  assert.deepEqual(check(staleFiles({ 'src/web/src/App.test.tsx': 'test("changed");\n' })), {
    ok: true,
  });
});

test('a root build input change makes both targets stale', () => {
  assert.deepEqual(check(staleFiles({ 'package-lock.json': '{"lockfileVersion":4}\n' })), {
    ok: false,
    problems: [
      'web: package-lock.json changed since the last build',
      'server: package-lock.json changed since the last build',
    ],
  });
});

test('the configured targets include the artifacts and manifests screenshots consumes', () => {
  assert.deepEqual(
    BUILD_TARGETS.map((target) => [target.name, target.artifact, target.manifest]),
    [
      ['web', 'src/web/dist/index.html', 'src/web/dist/.build.json'],
      ['server', 'src/server/dist/app.js', 'src/server/dist/.build.json'],
    ],
  );
});

test('hashContent is SHA-256 over the exact bytes', () => {
  assert.equal(
    hashContent(Buffer.from('hello')),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  );
});
