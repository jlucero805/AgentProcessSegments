import { readdirSync } from 'node:fs';
import path from 'node:path';

const OS_MODULES = new Set(['os', 'node:os']);
const TEMP_DIR_NEEDLES = ['mkdtemp', ['os', 'tmpdir('].join('.')];
/** Building a require in an ESM test exists only to launder a banned module. */
const REQUIRE_FACTORY_NEEDLES = ['createRequire'];
/** Node's module escape hatch has no legitimate use in an ESM test. */
const BUILTIN_MODULE_NEEDLES = ['getBuiltinModule'];
/** `require('node:os').tmpdir` with a dot, optional dot, or literal bracket. */
const CHAINED_OS_REQUIRE =
  /(?<![.\w$])require\s*\(\s*['"](?:node:os|os)['"]\s*\)\s*(?:\?\.|\.)?\s*(?:tmpdir\b|\[\s*['"]tmpdir['"]\s*\])/;
/** Dynamic imports of the os builtin are never needed by an ESM test. */
const DYNAMIC_OS_IMPORT = /\bimport\s*\(\s*['"`](?:node:os|os)['"`]\s*\)/;
/** Any non-literal-tmpdir bracket key after `require('node:os')`. */
const INLINE_OS_COMPUTED =
  /(?<![.\w$])require\s*\(\s*['"](?:node:os|os)['"]\s*\)\s*(?:\?\.)?\s*\[(?!\s*['"]tmpdir['"]\s*\])/;
/** Computed-key destructuring from `require('node:os')`. */
const REQUIRE_COMPUTED_DESTRUCTURE =
  /\b(?:const|let|var)\s*\{[^}]*\[[^\]]*\][^}]*\}\s*=\s*require\(\s*['"](?:node:os|os)['"]\s*\)/;
/** Direct literal `process.env` TMPDIR access or destructuring. */
const DIRECT_TMPDIR_ENV = [
  /\bprocess\s*(?:\?\.|\.)\s*env\s*(?:\?\.|\.)\s*TMPDIR\b/,
  /\bprocess\s*(?:\?\.|\.)\s*env\s*(?:\?\.)?\s*\[\s*['"`]TMPDIR['"`]\s*\]/,
  /\b(?:const|let|var)\s*\{[^}]*\bTMPDIR\b[^}]*\}\s*=\s*process\s*(?:\?\.|\.)\s*env\b/,
];
const IMPORT_FROM = /\bimport\b(?!\.)([^'"]*?)from\s*['"]([^'"]+)['"]/g;
const IMPORT_EQUALS =
  /\bimport\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_NAMESPACE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_DESTRUCTURE =
  /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Local names bound to a whole `os` module. */
function osBindings(source) {
  const bindings = [];

  for (const match of source.matchAll(IMPORT_FROM)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    const clause = match[1] ?? '';
    const defaultBinding = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause)?.[1];
    const namespaceBinding = /^\s*\*\s+as\s+([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause)?.[1];
    if (defaultBinding !== undefined) bindings.push(defaultBinding);
    if (namespaceBinding !== undefined) bindings.push(namespaceBinding);
  }

  for (const match of source.matchAll(IMPORT_EQUALS)) {
    if (OS_MODULES.has(match[2] ?? '')) bindings.push(match[1] ?? '');
  }

  for (const match of source.matchAll(REQUIRE_NAMESPACE)) {
    if (OS_MODULES.has(match[2] ?? '')) bindings.push(match[1] ?? '');
  }

  return bindings.filter((binding) => binding !== '');
}

/**
 * Reasons `file` may create a host temp dir instead of using the workspace helper.
 * Each finding ends with `options.message`.
 */
export function tempDirOffenders(file, source, options) {
  const offenders = [];
  const add = (reason) => {
    offenders.push(`${file}: ${reason}; ${options.message}`);
  };

  for (const needle of TEMP_DIR_NEEDLES) {
    if (source.includes(needle)) add(`contains "${needle}"`);
  }

  for (const needle of REQUIRE_FACTORY_NEEDLES) {
    if (source.includes(needle)) add(`builds a require with ${needle}`);
  }

  for (const needle of BUILTIN_MODULE_NEEDLES) {
    if (source.includes(needle)) add('uses process.getBuiltinModule');
  }

  if (CHAINED_OS_REQUIRE.test(source)) {
    add('calls tmpdir inline from require("node:os")');
  }

  if (DYNAMIC_OS_IMPORT.test(source)) {
    add('dynamically imports os');
  }

  if (INLINE_OS_COMPUTED.test(source)) {
    add('accesses require("node:os") with a computed key');
  }

  if (REQUIRE_COMPUTED_DESTRUCTURE.test(source)) {
    add('computed key destructured from require("node:os")');
  }

  if (DIRECT_TMPDIR_ENV.some((pattern) => pattern.test(source))) {
    add('reads TMPDIR from process.env');
  }

  for (const match of source.matchAll(IMPORT_FROM)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    if (/\btmpdir\b/.test(match[1] ?? '')) add('imports tmpdir from node:os');
  }

  for (const match of source.matchAll(REQUIRE_DESTRUCTURE)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    if (/\btmpdir\b/.test(match[1] ?? '')) {
      add('destructures tmpdir from require("node:os")');
    }
  }

  for (const binding of osBindings(source)) {
    const name = escapeRegExp(binding);
    if (new RegExp(`\\b${name}\\s*(?:\\?\\.|\\.)\\s*tmpdir\\b`).test(source)) {
      add(`${binding}.tmpdir is used`);
    }
    if (new RegExp(`\\b${name}\\s*(?:\\?\\.)?\\s*\\[\\s*['"]tmpdir['"]\\s*\\]`).test(source)) {
      add(`${binding}["tmpdir"] is used`);
    }
    if (
      new RegExp(
        `\\b${name}\\s*(?:\\?\\.)?\\s*\\[(?!\\s*['"]tmpdir['"]\\s*\\])`,
      ).test(source)
    ) {
      add(`${binding} is accessed with a computed key`);
    }
    if (
      new RegExp(
        `\\b(?:const|let|var)\\s*\\{[^}]*\\btmpdir\\b[^}]*\\}\\s*=\\s*${name}\\b`,
      ).test(source)
    ) {
      add(`tmpdir is destructured from ${binding}`);
    }
    if (
      new RegExp(
        `\\b(?:const|let|var)\\s*\\{[^}]*\\[[^\\]]*\\][^}]*\\}\\s*=\\s*${name}\\b`,
      ).test(source)
    ) {
      add(`computed key is destructured from ${binding}`);
    }
  }

  return offenders;
}

/**
 * Recursively list regular files under `root` whose names end with any of
 * `extensions`, relative to `root`, sorted.
 */
export function walkSourceFiles(root, extensions) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
        files.push(path.relative(root, full));
      }
    }
  };
  walk(root);
  return files.sort();
}
