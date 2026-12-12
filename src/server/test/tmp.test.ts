import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { walkFiles } from '../src/util/files.js';
import { runProcess } from './run-process.js';
import { tmpDir, tmpRoot } from './tmp.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');
const sweeper = path.join(repo, 'scripts', 'clean-test-tmp.mjs');

async function runSweeper(
  tmpDirPath: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  const result = await runProcess(process.execPath, [sweeper, ...args], {
    env: { ...process.env, TMPDIR: tmpDirPath },
    signal,
  });
  return result.stdout;
}

const OS_MODULE = /^(?:node:)?os$/;
const IMPORT_FROM = /\bimport\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/g;
const IMPORT_EQUALS =
  /\bimport\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])(?:node:)?os\2\s*\)/g;
const REQUIRE_OS_BINDING =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])(?:node:)?os\2\s*\)/g;
const REQUIRE_TMPDIR =
  /require\(\s*(['"])(?:node:)?os\1\s*\)\s*(?:\??\.\s*tmpdir\b|\??\.?\s*\[\s*(['"])tmpdir\2\s*\])/;
const DESTRUCTURE_REQUIRE =
  /\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*require\(\s*(['"])(?:node:)?os\2\s*\)/g;

/** Escape one identifier so it can be embedded in a regular expression. */
function escapeIdentifier(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `binding.tmpdir`, `binding?.tmpdir`, or `binding['tmpdir']`. */
function memberReads(binding: string): RegExp {
  const name = escapeIdentifier(binding);
  return new RegExp(
    `\\b${name}\\s*(?:\\??\\.\\s*tmpdir\\b|\\??\\.?\\s*\\[\\s*(['"])tmpdir\\1\\s*\\])`,
  );
}

/** `const { ... } = binding` for one os binding. */
function destructuresFrom(binding: string): RegExp {
  return new RegExp(
    `\\b(?:const|let|var)\\s*\\{([\\s\\S]*?)\\}\\s*=\\s*${escapeIdentifier(binding)}\\s*;?`,
    'g',
  );
}

/**
 * Every reason `source`, a test file relative to `testDir`, must not create its own
 * temp directory. Raw literals stay as backstops, so a commented-out `os.tmpdir()`
 * or `mkdtemp` keeps failing as it always has.
 */
function tempDirOffenders(file: string, source: string): string[] {
  const reasons: string[] = [];
  const add = (reason: string): void => {
    const message = `${file}: ${reason}`;
    if (!reasons.includes(message)) reasons.push(message);
  };

  if (source.includes('mkdtemp')) {
    add('creates temp dirs with mkdtemp; use tmpDir() from ./tmp.js');
  }
  if (source.includes('os.tmpdir(')) {
    add('calls os.tmpdir(); use tmpDir() from ./tmp.js');
  }

  const bindings = new Set<string>();

  for (const match of source.matchAll(IMPORT_FROM)) {
    if (!OS_MODULE.test(match[3] ?? '')) continue;
    const clause = match[1] ?? '';

    const named = /\{([\s\S]*?)\}/.exec(clause);
    for (const entry of (named?.[1] ?? '').split(',')) {
      const imported = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim();
      if (imported === 'tmpdir') {
        add('imports tmpdir from node:os; use tmpDir() from ./tmp.js');
      }
    }

    const namespace = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (namespace?.[1] !== undefined) bindings.add(namespace[1]);

    const defaultBinding = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
    if (defaultBinding?.[1] !== undefined) bindings.add(defaultBinding[1]);
  }

  for (const match of source.matchAll(IMPORT_EQUALS)) {
    if (match[1] !== undefined) bindings.add(match[1]);
  }
  for (const match of source.matchAll(REQUIRE_OS_BINDING)) {
    if (match[1] !== undefined) bindings.add(match[1]);
  }

  if (REQUIRE_TMPDIR.test(source)) {
    add('reads tmpdir from a require() of node:os; use tmpDir() from ./tmp.js');
  }

  for (const match of source.matchAll(DESTRUCTURE_REQUIRE)) {
    if (/\btmpdir\b/.test(match[1] ?? '')) {
      add('destructures tmpdir from node:os; use tmpDir() from ./tmp.js');
    }
  }

  for (const binding of bindings) {
    if (memberReads(binding).test(source)) {
      add(`reads tmpdir from ${binding}; use tmpDir() from ./tmp.js`);
    }
    for (const match of source.matchAll(destructuresFrom(binding))) {
      if (/\btmpdir\b/.test(match[1] ?? '')) {
        add(`destructures tmpdir from ${binding}; use tmpDir() from ./tmp.js`);
      }
    }
  }

  return reasons;
}

const tempDirFixtures: Array<{ file: string; source: string; rejected: boolean }> = [
  {
    file: 'named.ts',
    source: "import { tmpdir } from 'node:os';\ntmpdir();\n",
    rejected: true,
  },
  {
    file: 'named-bare.ts',
    source: "import { tmpdir as hostTmp } from 'os';\nhostTmp();\n",
    rejected: true,
  },
  {
    file: 'default.ts',
    source: "import nodeOs from 'node:os';\nnodeOs.tmpdir();\n",
    rejected: true,
  },
  {
    file: 'optional.ts',
    source: "import nodeOs from 'node:os';\nnodeOs?.tmpdir();\n",
    rejected: true,
  },
  {
    file: 'namespace.ts',
    source: "import * as nodeOs from 'node:os';\nnodeOs['tmpdir']();\n",
    rejected: true,
  },
  {
    file: 'destructured-require.ts',
    source: "const { tmpdir } = require('node:os');\n",
    rejected: true,
  },
  {
    file: 'renamed-require.ts',
    source: "const { tmpdir: hostTmp } = require('os');\n",
    rejected: true,
  },
  {
    file: 'require-binding.ts',
    source: "const nodeOs = require('node:os');\nnodeOs.tmpdir();\n",
    rejected: true,
  },
  {
    file: 'require-member.ts',
    source: "const hostTmp = require('node:os').tmpdir;\n",
    rejected: true,
  },
  {
    file: 'destructured-binding.ts',
    source: "import nodeOs from 'node:os';\nconst { tmpdir: hostTmp } = nodeOs;\n",
    rejected: true,
  },
  {
    file: 'import-equals.ts',
    source: "import nodeOs = require('node:os');\nnodeOs.tmpdir();\n",
    rejected: true,
  },
  {
    file: 'mkdtemp-alias.ts',
    source: "import { mkdtempSync as makeTemp } from 'node:fs';\n",
    rejected: true,
  },
  {
    file: 'mkdtemp-namespace.ts',
    source: "import * as fs from 'node:fs';\nfs.mkdtempSync('/tmp/host-');\n",
    rejected: true,
  },
  {
    file: 'homedir.ts',
    source: "import os from 'node:os';\nconst home = os.homedir();\n",
    rejected: false,
  },
  {
    file: 'named-homedir.ts',
    source: "import { homedir } from 'node:os';\nhomedir();\n",
    rejected: false,
  },
  {
    file: 'comment.ts',
    source: '// tmpdir() lives behind tmpDir() in test/tmp.ts\nconst value = 1;\n',
    rejected: false,
  },
  {
    file: 'unrelated-object.ts',
    source: 'const config = { tmpdir: 1 };\nconfig.tmpdir;\n',
    rejected: false,
  },
];

describe('test temp dirs', () => {
  it('creates fixtures under one per-file root', () => {
    const first = tmpDir('guard-first');
    const second = tmpDir('guard-first');

    expect(path.dirname(first)).toBe(tmpRoot());
    expect(path.dirname(second)).toBe(tmpRoot());
    expect(path.basename(tmpRoot())).toMatch(/^sbox-tests-/);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^guard-first-/);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  it('keeps temp-dir creation out of individual test files', () => {
    for (const fixture of tempDirFixtures) {
      const found = tempDirOffenders(fixture.file, fixture.source);
      if (fixture.rejected) {
        expect(found, `${fixture.file} must be rejected`).not.toEqual([]);
        expect(found.join('\n'), `${fixture.file} names its own path`).toContain(
          fixture.file,
        );
      } else {
        expect(found, `${fixture.file} must be allowed`).toEqual([]);
      }
    }

    const offenders: string[] = [];

    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      if (file === 'tmp.ts' || file === 'tmp.test.ts') continue;
      offenders.push(...tempDirOffenders(file, readFileSync(path.join(testDir, file), 'utf8')));
    }

    expect(
      offenders,
      'import tmpDir() from test/tmp.ts; do not create temp dirs directly',
    ).toEqual([]);
  });

  it('sweeps stale mkdtemp dirs only, and only with --apply', async ({ signal }) => {
    const fixture = tmpDir('sweeper');
    const candidate = path.join(fixture, 'aps-test-AAAAAA');
    mkdirSync(candidate);
    writeFileSync(path.join(candidate, 'payload.txt'), 'inside\n');

    const file = path.join(fixture, 'sbox-test-BBBBBB');
    writeFileSync(file, 'not a directory\n');
    const unrelated = path.join(fixture, 'keep-me');
    mkdirSync(unrelated);

    const target = path.join(fixture, 'target');
    mkdirSync(target);
    const link = path.join(fixture, 'sbox-test-CCCCCC');
    let linked = false;
    try {
      symlinkSync(target, link);
      linked = true;
    } catch {
      // Some filesystems do not allow symlinks for the test user.
    }

    const dryRun = await runSweeper(fixture, ['--older-than', '0'], signal);
    expect(dryRun).toContain(candidate);
    expect(dryRun).toContain('would remove 1');
    expect(existsSync(candidate)).toBe(true);

    const applied = await runSweeper(fixture, ['--older-than', '0', '--apply'], signal);
    expect(applied).toContain('removed 1');
    expect(existsSync(candidate)).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    if (linked) {
      expect(existsSync(link)).toBe(true);
      expect(existsSync(target)).toBe(true);
    }

    expect(await runSweeper(fixture, ['--older-than', '0'], signal)).toContain(
      'nothing to prune',
    );
  });
});

describe('mode helper source guard', () => {
  it('keeps modeOf in tmp.ts and rejects inline permission masks', () => {
    const localDefinition = /\b(?:function|const|let|var)\s+modeOf\b/;
    const inlineMask = /\.mode\s*&\s*(?:0o777|0x1ff|511)\b/;
    const offenders: string[] = [];

    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      if (file === 'tmp.ts' || file === 'tmp.test.ts') continue;
      const lines = readFileSync(path.join(testDir, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
          return;
        }
        if (localDefinition.test(line)) {
          offenders.push(`${file}:${index + 1} defines modeOf locally; import it from ./tmp.js`);
        }
        if (inlineMask.test(line)) {
          offenders.push(`${file}:${index + 1} masks permission bits inline; use modeOf()`);
        }
      });
    }

    expect(
      offenders,
      'import modeOf() from test/tmp.ts; do not define local copies or mask mode bits inline',
    ).toEqual([]);
  });
});
