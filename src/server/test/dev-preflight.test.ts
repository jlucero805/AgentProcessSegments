import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runProcess } from './run-process.js';
import { tmpDir } from './tmp.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const script = path.join(repoRoot, 'scripts', 'check-dev-deps.mjs');

interface Manifest {
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface Lockfile {
  packages: Record<
    string,
    { version?: string; devDependencies?: Record<string, string> }
  >;
}

function readManifest(relativePath: string): Manifest {
  return JSON.parse(
    readFileSync(path.join(repoRoot, relativePath), 'utf8'),
  ) as Manifest;
}

const packageJson = readManifest('package.json');
const serverPackageJson = readManifest('src/server/package.json');
const webPackageJson = readManifest('src/web/package.json');
const lockfile = JSON.parse(
  readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
) as Lockfile;

const MODES: ReadonlyArray<{ mode: string; tools: readonly string[] }> = [
  { mode: 'typecheck', tools: ['tsc'] },
  { mode: 'test', tools: ['vitest'] },
  { mode: 'lint-js', tools: ['eslint'] },
  { mode: 'lint-md', tools: ['markdownlint-cli2'] },
  { mode: 'build-web', tools: ['vite'] },
  { mode: 'build-server', tools: ['tsc'] },
  { mode: 'dev', tools: ['concurrently', 'tsx', 'vite'] },
  { mode: 'dev-web', tools: ['vite'] },
  { mode: 'dev-server', tools: ['tsx'] },
  { mode: 'preview-web', tools: ['vite'] },
];

function run(
  mode: string,
  args: string[] = [],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
) {
  return runProcess(process.execPath, [script, mode, ...args], options);
}

/** A minimal project root with no installed dev binaries. */
function emptyRoot(prefix: string): string {
  const root = tmpDir(prefix);
  writeFileSync(path.join(root, 'package.json'), '{"name":"fixture","private":true}\n');
  return root;
}

function executable(file: string): void {
  writeFileSync(file, '#!/usr/bin/env sh\nexit 0\n');
  chmodSync(file, 0o755);
}

describe('root dev dependency preflight', () => {
  it('is silent on a healthy install for every mode', async ({ signal }) => {
    for (const { mode } of MODES) {
      const result = await run(mode, [], {
        env: { ...process.env, NODE_ENV: 'production' },
        signal,
      });
      expect(result.status, mode).toBe(0);
      expect(result.stdout, mode).toBe('');
      expect(result.stderr, mode).toBe('');
    }
  }, 30_000);

  it('reports each missing tool with the install hint', async ({ signal }) => {
    const root = emptyRoot('dev-preflight-missing');

    for (const { mode, tools } of MODES) {
      const result = await run(mode, ['--root', root], {
        env: { ...process.env, NODE_ENV: 'production' },
        signal,
      });
      expect(result.status, mode).toBe(1);
      expect(result.stdout, mode).toBe('');
      expect(result.stderr, mode).toContain(
        `${mode}: missing devDependencies (${tools.join(', ')})`,
      );
      expect(result.stderr, mode).toContain('npm ci --include=dev');
      expect(result.stderr, mode).toContain('NODE_ENV=production');
      expect(result.stderr, mode).toContain('npm config get omit');
    }
  }, 30_000);

  it('checks only the tools each mode needs', async ({ signal }) => {
    for (const fixture of MODES) {
      const root = emptyRoot(`dev-preflight-${fixture.mode}`);
      const bin = path.join(root, 'node_modules', '.bin');
      mkdirSync(bin, { recursive: true });
      const installed = new Set(fixture.tools);
      for (const tool of fixture.tools) executable(path.join(bin, tool));

      for (const candidate of MODES) {
        const result = await run(candidate.mode, ['--root', root], {
          env: { ...process.env, NODE_ENV: 'production' },
          signal,
        });
        const label = `${fixture.mode} fixture / ${candidate.mode}`;
        const missing = candidate.tools.filter((tool) => !installed.has(tool));

        if (missing.length === 0) {
          expect(result.status, label).toBe(0);
          expect(result.stdout, label).toBe('');
          expect(result.stderr, label).toBe('');
        } else {
          expect(result.status, label).toBe(1);
          expect(result.stdout, label).toBe('');
          expect(result.stderr, label).toContain(
            `${candidate.mode}: missing devDependencies (${missing.join(', ')})`,
          );
        }
      }
    }

    const workspaceLookups: ReadonlyArray<{
      mode: string;
      tool: string;
      workspace: string;
      otherWorkspace: string;
    }> = [
      {
        mode: 'build-server',
        tool: 'tsc',
        workspace: 'src/server',
        otherWorkspace: 'src/web',
      },
      {
        mode: 'build-web',
        tool: 'vite',
        workspace: 'src/web',
        otherWorkspace: 'src/server',
      },
      {
        mode: 'dev-web',
        tool: 'vite',
        workspace: 'src/web',
        otherWorkspace: 'src/server',
      },
      {
        mode: 'preview-web',
        tool: 'vite',
        workspace: 'src/web',
        otherWorkspace: 'src/server',
      },
      {
        mode: 'dev-server',
        tool: 'tsx',
        workspace: 'src/server',
        otherWorkspace: 'src/web',
      },
    ];

    for (const { mode, tool, workspace, otherWorkspace } of workspaceLookups) {
      const wrongRoot = emptyRoot(`dev-preflight-wrong-${mode}`);
      const wrongBin = path.join(wrongRoot, otherWorkspace, 'node_modules', '.bin');
      mkdirSync(wrongBin, { recursive: true });
      executable(path.join(wrongBin, tool));

      const wrong = await run(mode, ['--root', wrongRoot], {
        env: { ...process.env, NODE_ENV: 'production' },
        signal,
      });
      const wrongLabel = `${mode} with ${tool} only in ${otherWorkspace}`;
      expect(wrong.status, wrongLabel).toBe(1);
      expect(wrong.stdout, wrongLabel).toBe('');
      expect(wrong.stderr, wrongLabel).toContain(
        `${mode}: missing devDependencies (${tool})`,
      );

      const rightRoot = emptyRoot(`dev-preflight-right-${mode}`);
      const rightBin = path.join(rightRoot, workspace, 'node_modules', '.bin');
      mkdirSync(rightBin, { recursive: true });
      executable(path.join(rightBin, tool));

      const right = await run(mode, ['--root', rightRoot], {
        env: { ...process.env, NODE_ENV: 'production' },
        signal,
      });
      const rightLabel = `${mode} with ${tool} in ${workspace}`;
      expect(right.status, rightLabel).toBe(0);
      expect(right.stdout, rightLabel).toBe('');
      expect(right.stderr, rightLabel).toBe('');
    }
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'ignores global PATH shims and NODE_PATH packages',
    async ({ signal }) => {
      const root = emptyRoot('dev-preflight-global');
      const pathDir = tmpDir('dev-preflight-path');
      for (const { tools } of MODES) {
        for (const tool of tools) executable(path.join(pathDir, tool));
      }

      const nodePathDir = tmpDir('dev-preflight-node-path');
      for (const { tools } of MODES) {
        for (const tool of tools) {
          const packageDir = path.join(nodePathDir, 'node_modules', tool);
          mkdirSync(packageDir, { recursive: true });
          writeFileSync(
            path.join(packageDir, 'package.json'),
            JSON.stringify({ name: tool, main: 'index.js' }),
          );
          writeFileSync(path.join(packageDir, 'index.js'), 'module.exports = 1;\n');
        }
      }

      for (const { mode, tools } of MODES) {
        const result = await run(mode, ['--root', root], {
          env: {
            ...process.env,
            NODE_ENV: 'production',
            PATH: pathDir,
            NODE_PATH: path.join(nodePathDir, 'node_modules'),
          },
          signal,
        });
        expect(result.status, mode).toBe(1);
        expect(result.stdout, mode).toBe('');
        for (const tool of tools) expect(result.stderr, mode).toContain(tool);
      }
    },
    30_000,
  );

  it('wires the preflight into the root and workspace scripts', () => {
    const rootHooks: ReadonlyArray<readonly [string, string]> = [
      ['prelint:js', 'node scripts/check-dev-deps.mjs lint-js'],
      ['prelint:md', 'node scripts/check-dev-deps.mjs lint-md'],
      ['predev', 'node scripts/check-dev-deps.mjs dev'],
    ];
    for (const [hook, command] of rootHooks) {
      expect(packageJson.scripts?.[hook], hook).toBe(command);
    }
    for (const hook of [
      'prebuild',
      'pretypecheck',
      'prelint',
      'pretest',
      'pree2e',
    ]) {
      expect(packageJson.scripts?.[hook], `${hook} is covered by a workspace hook`).toBe(
        undefined,
      );
    }

    const workspaces: ReadonlyArray<readonly [string, Manifest]> = [
      ['src/server', serverPackageJson],
      ['src/web', webPackageJson],
    ];
    for (const [workspace, manifest] of workspaces) {
      expect(manifest.scripts?.['pretest'], `${workspace} pretest`).toBe(
        'node ../../scripts/check-dev-deps.mjs test',
      );
      expect(manifest.scripts?.['pretypecheck'], `${workspace} pretypecheck`).toBe(
        'node ../../scripts/check-dev-deps.mjs typecheck',
      );
      expect(
        manifest.devDependencies?.typescript,
        `${workspace} typescript`,
      ).toBe('~6.0.3');
      expect(
        lockfile.packages[workspace]?.devDependencies?.typescript,
        `${workspace} lockfile typescript`,
      ).toBe('~6.0.3');
    }
    expect(lockfile.packages['node_modules/typescript']?.version).toBe('6.0.3');

    const webHooks: ReadonlyArray<readonly [string, string]> = [
      ['prebuild', 'node ../../scripts/check-dev-deps.mjs build-web'],
      ['predev', 'node ../../scripts/check-dev-deps.mjs dev-web'],
      ['prepreview', 'node ../../scripts/check-dev-deps.mjs preview-web'],
    ];
    for (const [hook, command] of webHooks) {
      expect(webPackageJson.scripts?.[hook], `src/web ${hook}`).toBe(command);
    }

    const serverHooks: ReadonlyArray<readonly [string, string]> = [
      ['prebuild', 'node ../../scripts/check-dev-deps.mjs build-server'],
      ['predev', 'node ../../scripts/check-dev-deps.mjs dev-server'],
    ];
    for (const [hook, command] of serverHooks) {
      expect(serverPackageJson.scripts?.[hook], `src/server ${hook}`).toBe(command);
    }

    expect(packageJson.scripts?.['typecheck']).toBe(
      'npm run typecheck --workspace src/server && npm run typecheck --workspace src/web',
    );
    expect(packageJson.scripts?.['test']).toBe(
      'npm test --workspace src/server && npm run test:server-umask && npm test --workspace src/web && npm run test:e2e-env',
    );
    expect(packageJson.scripts?.['lint']).toBe(
      'npm run --silent lint:js && npm run --silent check:web-timer-waits && npm run --silent check:web-terminal-add && npm run --silent check:web-wait-budgets && npm run --silent lint:sh && npm run --silent lint:actions && npm run --silent lint:unit && npm run --silent lint:md',
    );
    expect(packageJson.scripts?.['lint:unit']).toBe(
      'node scripts/verify-systemd-unit.mjs && node scripts/verify-systemd-unit.mjs --unit deploy/agent-process-segments-terminal.service',
    );
  }, 30_000);

  it('rejects an unknown mode with a usage error', async ({ signal }) => {
    const result = await run('bogus', [], { signal });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('unknown mode: bogus');
    expect(result.stderr).toContain(
      'Usage: node scripts/check-dev-deps.mjs <typecheck|test|lint-js|lint-md|build-web|build-server|dev|dev-web|dev-server|preview-web> [--root <dir>]',
    );
  }, 30_000);
});
