// Build-freshness policy for proof scripts that consume built output.
//
// scripts/screenshots.mjs runs the built server and the built SPA, so a stale
// dist silently captures old UI. The capture test cannot prove this itself:
// CI runs it without a build or Puppeteer. Keeping the policy here, with the
// filesystem reads injected, lets scripts/e2e/build-freshness.test.mjs prove
// every branch without touching a real build.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// These repository-level files decide which toolchain and versions build the
// artifacts, so a change to any of them invalidates both builds.
const ROOT_FILES = Object.freeze(['package.json', 'package-lock.json', 'tsconfig.base.json']);

export const MANIFEST_VERSION = 1;
export const MANIFEST_ALGORITHM = 'sha256';

const HASH_PATTERN = /^[0-9a-f]{64}$/;

// Each target records the same inputs it used to build. The manifest lives in
// dist so Vite's empty-outdir step drops it before a fresh web build; a failed
// build therefore cannot leave a manifest that still passes.
export const BUILD_TARGETS = Object.freeze([
  Object.freeze({
    name: 'web',
    artifact: 'src/web/dist/index.html',
    manifest: 'src/web/dist/.build.json',
    // public/ is where the bundled webfont lives (Vite copies it verbatim into
    // dist), so a replaced font file must make the built SPA stale too.
    dirs: Object.freeze(['src/web/public', 'src/web/src']),
    files: Object.freeze([
      'src/web/index.html',
      'src/web/package.json',
      'src/web/vite.config.ts',
      'src/web/tailwind.config.js',
      'src/web/postcss.config.js',
      'src/web/tsconfig.json',
      'src/web/tsconfig.node.json',
      ...ROOT_FILES,
    ]),
    // Colocated web tests do not feed the Vite build.
    ignore: /\.test\.[^/]+$/,
  }),
  Object.freeze({
    name: 'server',
    artifact: 'src/server/dist/app.js',
    manifest: 'src/server/dist/.build.json',
    dirs: Object.freeze(['src/server/src']),
    files: Object.freeze([
      'src/server/package.json',
      'src/server/tsconfig.json',
      ...ROOT_FILES,
    ]),
    ignore: null,
  }),
]);

export function walkFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

export function toPosix(file) {
  return file.split(path.sep).join('/');
}

export function hashContent(content) {
  return createHash(MANIFEST_ALGORITHM).update(content).digest('hex');
}

/**
 * List every file that feeds a target's build. The walker and stat reads are
 * injected so tests can use a fake tree.
 *
 * @returns {{ files: string[] } | { missing: string }}
 */
export function collectInputFiles({ root, target, stat = statSync, walk = walkFiles }) {
  const files = new Set();

  for (const dir of target.dirs) {
    let found;
    try {
      found = walk(path.join(root, dir));
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: dir };
      throw error;
    }
    for (const file of found) {
      if (target.ignore?.test(file)) continue;
      files.add(file);
    }
  }

  // A missing optional file (for example a renamed build config) is skipped;
  // only the artifact itself must exist.
  for (const relative of target.files) {
    const file = path.join(root, relative);
    try {
      stat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    files.add(file);
  }

  return { files: [...files] };
}

function hashInputs({ root, target, stat, walk, readFile }) {
  const collected = collectInputFiles({ root, target, stat, walk });
  if (collected.missing) return collected;

  const hashes = {};
  const entries = collected.files
    .map((file) => [toPosix(path.relative(root, file)), file])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  for (const [relative, file] of entries) {
    let content;
    try {
      content = readFile(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: relative };
      throw error;
    }
    hashes[relative] = hashContent(content);
  }

  return { hashes };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeRelativePath(key) {
  if (typeof key !== 'string' || key === '' || key.includes('\\')) return false;
  if (path.posix.isAbsolute(key)) return false;
  return key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function parseManifest(content, target) {
  let manifest;
  try {
    manifest = JSON.parse(String(content));
  } catch {
    return { error: 'is not valid JSON' };
  }
  if (!isPlainObject(manifest)) return { error: 'is not a JSON object' };
  if (manifest.version !== MANIFEST_VERSION) {
    return { error: `has unsupported version ${String(manifest.version)}` };
  }
  if (manifest.target !== target.name) {
    return { error: `is for target ${String(manifest.target)}, not ${target.name}` };
  }
  if (manifest.algorithm !== MANIFEST_ALGORITHM) {
    return { error: `uses ${String(manifest.algorithm)}, not ${MANIFEST_ALGORITHM}` };
  }
  if (!isPlainObject(manifest.inputs)) return { error: 'does not list inputs' };

  for (const [key, digest] of Object.entries(manifest.inputs)) {
    if (!isSafeRelativePath(key)) return { error: `has an unsafe input path: ${key}` };
    if (typeof digest !== 'string' || !HASH_PATTERN.test(digest)) {
      return { error: `has an invalid digest for ${key}` };
    }
  }

  return { inputs: manifest.inputs };
}

function compareProblems({ root, target, readFile, stat, walk }) {
  const manifestPath = path.join(root, target.manifest);
  let content;
  try {
    content = readFile(manifestPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return [`${target.name}: ${target.manifest} is missing`];
    throw error;
  }

  const manifest = parseManifest(content, target);
  if (manifest.error) {
    return [`${target.name}: ${target.manifest} is corrupt (${manifest.error})`];
  }

  const current = hashInputs({ root, target, stat, walk, readFile });
  if (current.missing) return [`${target.name}: ${current.missing} is missing`];

  const problems = [];
  const names = [...new Set([...Object.keys(manifest.inputs), ...Object.keys(current.hashes)])].sort(
    (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  );
  for (const name of names) {
    if (!Object.hasOwn(current.hashes, name)) {
      problems.push(`${target.name}: ${name} was removed since the last build`);
    } else if (!Object.hasOwn(manifest.inputs, name)) {
      problems.push(`${target.name}: ${name} was added since the last build`);
    } else if (manifest.inputs[name] !== current.hashes[name]) {
      problems.push(`${target.name}: ${name} changed since the last build`);
    }
  }
  return problems;
}

/**
 * Return ready-to-print problems when either built tree is missing, lacks a
 * valid manifest, or no longer matches its recorded input hashes. Pure apart
 * from the injected reads.
 *
 * @returns {{ ok: true } | { ok: false, problems: string[] }}
 */
export function checkBuildFreshness({
  root,
  stat = statSync,
  walk = walkFiles,
  readFile = readFileSync,
}) {
  const problems = [];

  for (const target of BUILD_TARGETS) {
    try {
      stat(path.join(root, target.artifact));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        problems.push(`${target.name}: ${target.artifact} is missing`);
        continue;
      }
      throw error;
    }

    problems.push(...compareProblems({ root, target, readFile, stat, walk }));
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
