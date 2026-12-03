// Build-freshness policy for proof scripts that consume built output.
//
// scripts/screenshots.mjs runs the built server and the built SPA, so a stale
// dist silently captures old UI. The capture test cannot prove this itself:
// CI runs it without a build or Puppeteer. Keeping the policy here, with the
// filesystem reads injected, lets scripts/e2e/build-freshness.test.mjs prove
// every branch without touching a real build.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

// These repository-level files decide which toolchain and versions build the
// artifacts, so a change to any of them invalidates both builds.
const ROOT_FILES = Object.freeze(['package.json', 'package-lock.json', 'tsconfig.base.json']);

// Entry artifacts are rewritten by every successful build. Do not use the
// oldest/newest file in dist: tsc leaves outputs for deleted sources behind.
export const BUILD_TARGETS = Object.freeze([
  Object.freeze({
    name: 'web',
    artifact: 'src/web/dist/index.html',
    dirs: Object.freeze(['src/web/src']),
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
    dirs: Object.freeze(['src/server/src']),
    files: Object.freeze([
      'src/server/package.json',
      'src/server/tsconfig.json',
      ...ROOT_FILES,
    ]),
    ignore: null,
  }),
]);

function walkFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function newestInput({ root, target, stat, walk }) {
  let newest = null;
  for (const dir of target.dirs) {
    let files;
    try {
      files = walk(path.join(root, dir));
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: dir };
      throw error;
    }
    for (const file of files) {
      if (target.ignore?.test(file)) continue;
      let fileStat;
      try {
        fileStat = stat(file);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      if (!newest || fileStat.mtimeMs > newest.mtimeMs) {
        newest = { file, mtimeMs: fileStat.mtimeMs };
      }
    }
  }

  // A missing optional file (for example a renamed build config) is skipped;
  // only the artifact itself must exist.
  for (const relative of target.files) {
    const file = path.join(root, relative);
    let fileStat;
    try {
      fileStat = stat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (!newest || fileStat.mtimeMs > newest.mtimeMs) {
      newest = { file, mtimeMs: fileStat.mtimeMs };
    }
  }

  return { newest };
}

/**
 * Return ready-to-print problems when either built tree is missing or older
 * than its inputs. Pure apart from the injected stat/walk reads.
 *
 * @returns {{ ok: true } | { ok: false, problems: string[] }}
 */
export function checkBuildFreshness({ root, stat = statSync, walk = walkFiles }) {
  const problems = [];

  for (const target of BUILD_TARGETS) {
    const artifactPath = path.join(root, target.artifact);
    let artifact;
    try {
      artifact = stat(artifactPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        problems.push(`${target.name}: ${target.artifact} is missing`);
        continue;
      }
      throw error;
    }

    const { newest, missing } = newestInput({ root, target, stat, walk });
    if (missing) {
      problems.push(`${target.name}: ${missing} is missing`);
      continue;
    }
    if (newest && newest.mtimeMs > artifact.mtimeMs) {
      problems.push(
        `${target.name}: ${path.relative(root, newest.file)} is newer than ${target.artifact}`,
      );
    }
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
