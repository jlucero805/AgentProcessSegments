// Write the content-hash manifest that scripts/e2e/build-freshness.mjs checks
// before a proof script consumes built output. The workspace build scripts run
// this after a successful compile, so the manifest only exists for a build
// that completed.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILD_TARGETS,
  MANIFEST_ALGORITHM,
  MANIFEST_VERSION,
  collectInputFiles,
  hashContent,
  toPosix,
} from './build-freshness.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Resolve a target name from BUILD_TARGETS.
 *
 * @param {string} name
 */
export function findBuildTarget(name) {
  const target = BUILD_TARGETS.find((candidate) => candidate.name === name);
  if (!target) throw new Error(`unknown build target: ${name}`);
  return target;
}

/**
 * Build the manifest object for one target. The filesystem reads are
 * injectable so tests can prove the shape without running Vite or tsc.
 */
export function createBuildManifest({
  root = repoRoot,
  target,
  stat = statSync,
  walk,
  readFile = readFileSync,
}) {
  const buildTarget = typeof target === 'string' ? findBuildTarget(target) : target;
  if (!buildTarget) throw new Error('missing build target');

  const collected = collectInputFiles({ root, target: buildTarget, stat, walk });
  if (collected.missing) throw new Error(`${buildTarget.name}: ${collected.missing} is missing`);

  const inputs = {};
  const entries = collected.files
    .map((file) => [toPosix(path.relative(root, file)), file])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  for (const [relative, file] of entries) {
    let content;
    try {
      content = readFile(file);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error(`${buildTarget.name}: ${relative} is missing`, { cause: error });
      }
      throw error;
    }
    inputs[relative] = hashContent(content);
  }

  return {
    version: MANIFEST_VERSION,
    target: buildTarget.name,
    algorithm: MANIFEST_ALGORITHM,
    inputs,
  };
}

/** Write one target's manifest under its dist directory. */
export function writeBuildManifest({
  root = repoRoot,
  target,
  stat = statSync,
  walk,
  readFile = readFileSync,
}) {
  const buildTarget = typeof target === 'string' ? findBuildTarget(target) : target;
  if (!buildTarget) throw new Error('missing build target');

  const manifest = createBuildManifest({ root, target: buildTarget, stat, walk, readFile });
  const manifestPath = path.join(root, buildTarget.manifest);
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifestPath;
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const name = process.argv[2];
  const valid = process.argv.length === 3 && BUILD_TARGETS.some((target) => target.name === name);
  if (!valid) {
    console.error('usage: node scripts/e2e/build-manifest.mjs <web|server>');
    process.exit(2);
  }

  try {
    writeBuildManifest({ root: repoRoot, target: name });
  } catch (error) {
    console.error(`build-manifest: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
