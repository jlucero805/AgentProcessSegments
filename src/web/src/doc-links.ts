import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { SCREENSHOT_TYPES } from '../../server/src/docs/assets';
import {
  extractHeadings,
  helpSlugFromHref,
  resolveDocHref,
  resolveDocImage,
  slugForDocPath,
} from './docs';
import {
  SKIP_DIRECTORIES,
  extractDocLinks,
  isExternalHref,
  markdownFiles,
  undefinedReferenceLabels,
} from './doc-links-core.mjs';
import type { DocLink } from './doc-links-core.mjs';

export type { CollectedDocLink, DocLink } from './doc-links-core.mjs';
export {
  collectDocLinks,
  extractDocLinks,
  isExternalHref,
  markdownFiles,
  undefinedReferenceLabels,
} from './doc-links-core.mjs';

export interface DocLinkProblem {
  /** Repo-relative path with forward slashes. */
  file: string;
  line: number;
  target: string;
  reason: string;
}

interface LinkContext {
  root: string;
  file: string;
  absoluteFile: string;
  link: DocLink;
  headingIds: (absoluteFile: string) => string[];
}

interface ResolvedLinkTarget {
  /** Repo-relative path with forward slashes. */
  relative: string;
  absolute: string;
  fragment: string | null;
}

type LinkResolution = { target: ResolvedLinkTarget } | { error: string } | null;

/**
 * Resolve a raw Markdown destination to a repo path and fragment.
 *
 * `null` means the destination is not a repo link (external, protocol-relative,
 * or the app's bare `?query` form). Errors are the reasons `checkDocLinks`
 * reports, so a caller can skip targets another check already owns.
 */
function resolveLinkTarget(root: string, absoluteFile: string, raw: string): LinkResolution {
  if (raw === '') return { error: 'empty link target' };
  // External schemes and protocol-relative URLs are never fetched; a bare
  // `?query` is the app's own deep-link form and names no file.
  if (isExternalHref(raw) || raw.startsWith('//') || raw.startsWith('?')) return null;

  const hash = raw.indexOf('#');
  const fragment = hash >= 0 ? raw.slice(hash + 1) : null;
  const withoutFragment = hash >= 0 ? raw.slice(0, hash) : raw;
  const query = withoutFragment.indexOf('?');
  const pathPart = query >= 0 ? withoutFragment.slice(0, query) : withoutFragment;

  let decodedPath: string;
  let decodedFragment: string | null = null;
  try {
    decodedPath = decodeURIComponent(pathPart);
    if (fragment !== null) decodedFragment = decodeURIComponent(fragment);
  } catch {
    return { error: 'unreadable link' };
  }

  if (decodedPath === '' && decodedFragment === null) return { error: 'empty link target' };

  const resolved =
    decodedPath === ''
      ? absoluteFile
      : path.resolve(
          decodedPath.startsWith('/') ? root : path.dirname(absoluteFile),
          decodedPath.startsWith('/') ? `.${decodedPath}` : decodedPath,
        );

  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return { error: 'path escapes the repository' };
  }
  return {
    target: {
      relative: relative.split(path.sep).join('/'),
      absolute: resolved,
      fragment: decodedFragment,
    },
  };
}

function checkLink({ root, file, absoluteFile, link, headingIds }: LinkContext): DocLinkProblem | null {
  const raw = link.target.trim();
  const problem = (reason: string): DocLinkProblem => ({ file, line: link.line, target: raw, reason });

  const resolution = resolveLinkTarget(root, absoluteFile, raw);
  if (resolution === null) return null;
  if ('error' in resolution) return problem(resolution.error);

  const target = resolution.target.absolute;
  if (!existsSync(target)) return problem('missing file');
  if (resolution.target.fragment === null) return null;

  let isFile = false;
  try {
    isFile = statSync(target).isFile();
  } catch {
    return problem('unreadable file');
  }
  if (!isFile || !/\.(md|markdown)$/i.test(target)) {
    return problem('fragment target is not Markdown');
  }

  let ids: string[];
  try {
    ids = headingIds(target);
  } catch {
    return problem('unreadable file');
  }
  if (!ids.includes(resolution.target.fragment)) {
    return problem(`no heading with id "${resolution.target.fragment}"`);
  }
  return null;
}

/**
 * Validate every local Markdown link, image, and `#fragment` in the corpus.
 *
 * Anchors use the in-app Help ids (`extractHeadings`), not GitHub's slugger,
 * because Help renders these pages and assigns ids only to h2/h3. External
 * URLs are skipped: the gate is deterministic and never touches the network.
 */
export function checkDocLinks(root: string): DocLinkProblem[] {
  const absoluteRoot = path.resolve(root);
  const headingCache = new Map<string, string[]>();
  const headingIds = (absoluteFile: string): string[] => {
    const cached = headingCache.get(absoluteFile);
    if (cached) return cached;
    const ids = extractHeadings(readFileSync(absoluteFile, 'utf8')).map((heading) => heading.id);
    headingCache.set(absoluteFile, ids);
    return ids;
  };

  const problems: DocLinkProblem[] = [];
  for (const file of markdownFiles(absoluteRoot)) {
    const absoluteFile = path.join(absoluteRoot, file);
    const markdown = readFileSync(absoluteFile, 'utf8');
    for (const link of extractDocLinks(markdown)) {
      const problem = checkLink({ root: absoluteRoot, file, absoluteFile, link, headingIds });
      if (problem) problems.push(problem);
    }
    for (const missing of undefinedReferenceLabels(markdown)) {
      problems.push({
        file,
        line: missing.line,
        target: `[${missing.label}]`,
        reason: 'no matching reference definition',
      });
    }
  }
  return problems.sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line,
  );
}

const DECISIONS_FILE = 'docs/03-decisions.md';
const DECISION_HEADING = /^## (D\d+)\.(?:\s|$)/;
const DECISION_PARAGRAPH = /^ {0,3}\*\*(Context|Decision|Cost)\.\*\*(?:\s|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type DecisionParagraphLabel = 'Context' | 'Decision' | 'Cost';

export interface DecisionEntryProblem {
  /** Repo-relative path with forward slashes. */
  file: string;
  line: number;
  /** The `D<n>` number of the entry that owns the duplicate. */
  entry: string;
  label: DecisionParagraphLabel;
  reason: string;
}

/**
 * Validate the paragraph structure of `docs/03-decisions.md`.
 *
 * Each top-level `## D<n>.` entry may carry at most one paragraph that starts
 * with `**Context.**`, `**Decision.**`, or `**Cost.**`. Only paragraph-leading
 * labels count, so prose that mentions a label stays free-form, and fenced code
 * is ignored. Other bold leads such as `**Superseded ...**` are deliberately
 * left alone: the gate owns duplication, not the full decision template.
 */
export function decisionEntryProblems(
  markdown: string,
  file = DECISIONS_FILE,
): DecisionEntryProblem[] {
  const problems: DecisionEntryProblem[] = [];
  let entry: { number: string; firstLines: Map<DecisionParagraphLabel, number> } | null = null;
  let paragraphStart = true;
  let fence: { char: string; length: number } | null = null;

  markdown.split(/\r?\n/).forEach((line, index) => {
    const lineNumber = index + 1;
    const fenceMatch = FENCE.exec(line);

    if (fence !== null) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.char &&
        fenceMatch[1]!.length >= fence.length &&
        fenceMatch[2]!.trim() === ''
      ) {
        fence = null;
        paragraphStart = true;
      }
      return;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      return;
    }

    const heading = DECISION_HEADING.exec(line);
    if (heading) {
      entry = { number: heading[1]!, firstLines: new Map() };
      paragraphStart = true;
      return;
    }
    if (/^## /.test(line)) {
      entry = null;
      paragraphStart = true;
      return;
    }
    if (line.trim() === '') {
      paragraphStart = true;
      return;
    }
    if (entry === null || !paragraphStart) {
      paragraphStart = false;
      return;
    }

    paragraphStart = false;
    const paragraph = DECISION_PARAGRAPH.exec(line);
    if (!paragraph) return;
    const label = paragraph[1] as DecisionParagraphLabel;
    const first = entry.firstLines.get(label);
    if (first === undefined) {
      entry.firstLines.set(label, lineNumber);
      return;
    }
    problems.push({
      file,
      line: lineNumber,
      entry: entry.number,
      label,
      reason: `${entry.number} has a second ${label} paragraph (first at line ${first})`,
    });
  });

  return problems;
}

/** Read the canonical decisions file and report repeated Context/Decision/Cost paragraphs. */
export function checkDecisionEntries(root: string): DecisionEntryProblem[] {
  const absoluteFile = path.join(path.resolve(root), DECISIONS_FILE);
  return decisionEntryProblems(readFileSync(absoluteFile, 'utf8'));
}

/** The only manifest authority; manifest problems have no line in that file. */
const MANIFEST_FILE = 'src/server/src/docs/manifest.ts';
const HELP_SLUG = /^[a-z0-9-]+$/;

/** The manifest fields the Help link gate needs. */
export interface HelpManifestEntry {
  slug: string;
  source: string;
}

function normalizeManifestSource(source: string): string | null {
  const normalized = source.replace(/\\/g, '/');
  if (normalized === '' || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return null;
  }
  return normalized;
}

/** Validate the manifest itself: slugs, sources, and the SPA's link routing. */
export function manifestProblems(
  root: string,
  manifest: readonly HelpManifestEntry[],
): DocLinkProblem[] {
  const absoluteRoot = path.resolve(root);
  const problems: DocLinkProblem[] = [];
  const report = (target: string, reason: string): void => {
    problems.push({ file: MANIFEST_FILE, line: 0, target, reason });
  };
  const slugs = new Set<string>();
  const sources = new Set<string>();

  for (const entry of manifest) {
    if (!HELP_SLUG.test(entry.slug)) {
      report(entry.slug, 'slug is not lowercase letters, digits, or hyphens');
    }
    if (slugs.has(entry.slug)) report(entry.slug, 'duplicate Help slug');
    else slugs.add(entry.slug);

    const source = normalizeManifestSource(entry.source);
    if (source === null) {
      report(entry.source, 'source is not a repo-relative path');
      continue;
    }
    if (sources.has(source)) report(entry.source, 'duplicate manifest source');
    else sources.add(source);

    if (!/\.(md|markdown)$/i.test(source)) report(entry.source, 'source is not a Markdown file');
    let exists = false;
    let isFile = false;
    try {
      const stat = statSync(path.join(absoluteRoot, source));
      exists = true;
      isFile = stat.isFile();
    } catch {
      // Reported below; the runtime filters missing sources out of the list.
    }
    if (!exists) report(entry.source, 'missing source file');
    else if (!isFile) report(entry.source, 'source is not a file');

    const mapped = slugForDocPath(source);
    if (mapped !== entry.slug) {
      report(
        entry.slug,
        `source "${source}" maps to slug "${mapped ?? '(none)'}", not "${entry.slug}"`,
      );
    }
  }
  return problems;
}

/** Parse a `?help=<slug>#<fragment>` target, keeping the raw fragment on a bad escape. */
function helpTarget(raw: string): { slug: string; fragment: string | null } | null {
  const slug = helpSlugFromHref(raw);
  if (slug === null) return null;
  const hash = raw.indexOf('#');
  if (hash < 0) return { slug, fragment: null };
  const fragment = raw.slice(hash + 1);
  try {
    return { slug, fragment: decodeURIComponent(fragment) };
  } catch {
    return { slug, fragment };
  }
}

const ASSET_PREFIX = '/api/docs/assets/';
const SCREENSHOT_ROOT = 'docs/screenshots/';
const IMAGE_NOT_SERVED = 'local image is not served by Help';
const TARGET_NOT_SERVED = 'local non-Markdown target is not served by Help';

function isExternalTarget(raw: string): boolean {
  return isExternalHref(raw) || raw.startsWith('//');
}

/** The asset URL Help builds for a repo-relative screenshot path. */
function screenshotAssetUrl(relative: string): string {
  return `${ASSET_PREFIX}${relative
    .slice(SCREENSHOT_ROOT.length)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}`;
}

/**
 * A local target is served only when it is a regular file under
 * `docs/screenshots/`, has a type the asset route serves, and `resolveDocImage`
 * maps it to the exact asset URL for that repo-relative path. External sources
 * are the caller's concern; missing and escaping targets stay `checkDocLinks`'
 * findings.
 */
function servedAssetProblem(
  root: string,
  absoluteFile: string,
  raw: string,
  notServed: string,
): string | null {
  const resolution = resolveLinkTarget(root, absoluteFile, raw);
  if (resolution === null) return notServed;
  if ('error' in resolution) return null;
  if (!existsSync(resolution.target.absolute)) return null;

  const relative = resolution.target.relative;
  if (!relative.startsWith(SCREENSHOT_ROOT)) return notServed;
  if (resolveDocImage(raw) !== screenshotAssetUrl(relative)) return notServed;

  let isFile = false;
  try {
    isFile = statSync(resolution.target.absolute).isFile();
  } catch {
    // Reported as not served below; checkDocLinks owns unreadable targets.
  }
  if (!isFile) return notServed;

  const extension = path.extname(relative).toLowerCase();
  if (!Object.hasOwn(SCREENSHOT_TYPES, extension)) return notServed;
  return null;
}

/**
 * A served page may embed only images the asset route serves: a regular,
 * supported-type file under `docs/screenshots/` whose `resolveDocImage` URL
 * names that same file. External, protocol-relative, data, and already-asset
 * sources need no check; missing targets and fragments stay `checkDocLinks`'
 * findings.
 */
function servedImageProblem(root: string, absoluteFile: string, raw: string): string | null {
  if (raw === '' || isExternalTarget(raw) || raw.startsWith(ASSET_PREFIX)) return null;
  if (raw.includes('#')) return null;
  if (raw.startsWith('?')) return IMAGE_NOT_SERVED;
  return servedAssetProblem(root, absoluteFile, raw, IMAGE_NOT_SERVED);
}

/**
 * Validate links on Help-served pages against the manifest.
 *
 * Only manifest sources are constrained: internal-only docs never render in
 * Help, so they may link anywhere in the repo. A served page may only point at
 * a manifest page (or a `?help=` slug that resolves to one), because Help
 * rewrites every local `*.md` link to `?help=<basename>` and the server 404s
 * anything the manifest does not list. Images must also resolve onto the asset
 * route, and local non-Markdown links must be served there too.
 */
export function checkHelpLinks(
  root: string,
  manifest: readonly HelpManifestEntry[],
): DocLinkProblem[] {
  const absoluteRoot = path.resolve(root);
  const problems = manifestProblems(absoluteRoot, manifest);

  const entries = new Map<string, HelpManifestEntry>();
  const served = new Set<string>();
  for (const entry of manifest) {
    const source = normalizeManifestSource(entry.source);
    if (source === null) continue;
    served.add(source);
    if (!entries.has(entry.slug)) entries.set(entry.slug, { slug: entry.slug, source });
  }

  const headingCache = new Map<string, string[] | null>();
  const headingIds = (source: string): string[] | null => {
    const cached = headingCache.get(source);
    if (cached !== undefined) return cached;
    let ids: string[] | null = null;
    try {
      ids = extractHeadings(readFileSync(path.join(absoluteRoot, source), 'utf8')).map(
        (heading) => heading.id,
      );
    } catch {
      // A missing source is a manifest problem; do not add anchor noise.
    }
    headingCache.set(source, ids);
    return ids;
  };

  for (const file of markdownFiles(absoluteRoot)) {
    if (!served.has(file)) continue;
    const absoluteFile = path.join(absoluteRoot, file);
    let markdown: string;
    try {
      markdown = readFileSync(absoluteFile, 'utf8');
    } catch {
      continue;
    }
    for (const link of extractDocLinks(markdown)) {
      const raw = link.target.trim();
      if (raw === '') continue; // checkDocLinks owns the empty target.
      const problem = (reason: string): DocLinkProblem => ({
        file,
        line: link.line,
        target: raw,
        reason,
      });

      if (link.kind === 'image') {
        const reason = servedImageProblem(absoluteRoot, absoluteFile, raw);
        if (reason !== null) problems.push(problem(reason));
        continue;
      }
      // Anchors and app-root routes name no repo file; anchors are
      // checkDocLinks' job and the SPA owns its own paths.
      if (raw.startsWith('#') || raw.startsWith('/')) continue;

      const help = helpTarget(raw);
      if (help !== null) {
        const entry = entries.get(help.slug);
        if (!entry) {
          problems.push(problem(`Help has no page for slug "${help.slug}"`));
          continue;
        }
        if (help.fragment !== null) {
          const ids = headingIds(entry.source);
          if (ids !== null && !ids.includes(help.fragment)) {
            problems.push(
              problem(`no heading with id "${help.fragment}" in Help page "${help.slug}"`),
            );
          }
        }
        continue;
      }

      const resolution = resolveLinkTarget(absoluteRoot, absoluteFile, raw);
      if (resolution === null || 'error' in resolution) continue;
      const relative = resolution.target.relative;
      // Missing and escaping targets are checkDocLinks' findings.
      if (!existsSync(resolution.target.absolute)) continue;
      const href = resolveDocHref(raw);
      const slug = helpSlugFromHref(href);
      if (slug === null) {
        // Fragments on non-Markdown targets are checkDocLinks' findings.
        if (resolution.target.fragment !== null) continue;
        if (!href.startsWith(ASSET_PREFIX)) {
          problems.push(problem(TARGET_NOT_SERVED));
        } else {
          const reason = servedAssetProblem(
            absoluteRoot,
            absoluteFile,
            raw,
            TARGET_NOT_SERVED,
          );
          if (reason !== null) problems.push(problem(reason));
        }
        continue;
      }

      const entry = entries.get(slug);
      if (!entry) {
        problems.push(problem(`Help has no page for "${relative}" (slug "${slug}")`));
      } else if (entry.source !== relative) {
        problems.push(problem(`Help slug "${slug}" serves "${entry.source}", not "${relative}"`));
      }
      // Fragments on direct Markdown links are checkDocLinks' job: it already
      // matches them against the same extractHeadings ids.
    }
  }

  return problems.sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line,
  );
}

/** The SPA's own Help target: a manifest slug and an optional rendered heading id. */
export interface SpaHelpTarget {
  slug: string;
  anchor?: string | null;
}

/** The SPA file that declares every in-app Help target. */
const SPA_LINKS_FILE = 'src/web/src/links.ts';
const SPA_SOURCE_ROOT = 'src/web/src';
const SPA_SOURCE = /\.tsx?$/;
const TEST_SOURCE = /\.test\.tsx?$/;
/** A literal slug in a `?help=` URL; templates (`?help=${...}`) never match. */
const LITERAL_HELP_URL = /\?help=([a-z0-9][a-z0-9-]*)/g;

function walkSources(directory: string, root: string, files: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) walkSources(absolute, root, files);
    } else if (entry.isFile() && SPA_SOURCE.test(entry.name)) {
      files.push(path.relative(root, absolute).split(path.sep).join('/'));
    }
  }
}

/** Repo-relative SPA source files, sorted. */
function spaSourceFiles(root: string): string[] {
  const directory = path.join(root, SPA_SOURCE_ROOT);
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  walkSources(directory, root, files);
  return files.sort();
}

/**
 * Validate the SPA's own Help targets and keep them centralized.
 *
 * `src/web/src/links.ts` declares every target; components import those
 * constants instead of spelling a slug. The scan is a text guard, not a parser:
 * it catches a quoted manifest slug or a literal `?help=<slug>` URL anywhere in
 * the SPA's non-test source (comments included) but not a slug assembled at
 * runtime.
 */
export function checkSpaHelpLinks(
  root: string,
  manifest: readonly HelpManifestEntry[],
  targets: readonly SpaHelpTarget[],
): DocLinkProblem[] {
  const absoluteRoot = path.resolve(root);
  const problems: DocLinkProblem[] = [];

  const entries = new Map<string, string>();
  for (const entry of manifest) {
    const source = normalizeManifestSource(entry.source);
    if (source === null) continue;
    if (!entries.has(entry.slug)) entries.set(entry.slug, source);
  }

  const headingCache = new Map<string, string[] | null>();
  const headingIds = (source: string): string[] | null => {
    const cached = headingCache.get(source);
    if (cached !== undefined) return cached;
    let ids: string[] | null = null;
    try {
      ids = extractHeadings(readFileSync(path.join(absoluteRoot, source), 'utf8')).map(
        (heading) => heading.id,
      );
    } catch {
      // A missing source is a manifest problem; do not add anchor noise.
    }
    headingCache.set(source, ids);
    return ids;
  };

  const reportTarget = (target: string, reason: string): void => {
    problems.push({ file: SPA_LINKS_FILE, line: 0, target, reason });
  };

  for (const target of targets) {
    const source = entries.get(target.slug);
    if (source === undefined) {
      reportTarget(target.slug, `Help has no page for slug "${target.slug}" (SPA Help target)`);
      continue;
    }
    const anchor = target.anchor ?? null;
    if (anchor === null) continue;
    const ids = headingIds(source);
    if (ids !== null && !ids.includes(anchor)) {
      reportTarget(
        `${target.slug}#${anchor}`,
        `no heading with id "${anchor}" in Help page "${target.slug}" (SPA Help target)`,
      );
    }
  }

  // A quoted manifest slug is a second copy of a target, in any of the three
  // quote styles. Slugs are `[a-z0-9-]`, so they need no regex escaping.
  const slugs = [...new Set(manifest.map((entry) => entry.slug))].filter((slug) =>
    HELP_SLUG.test(slug),
  );
  const quotedSlug =
    slugs.length === 0 ? null : new RegExp(`(['"\`])(${slugs.join('|')})\\1`, 'g');

  for (const file of spaSourceFiles(absoluteRoot)) {
    if (file === SPA_LINKS_FILE || TEST_SOURCE.test(file)) continue;
    if (file.split('/').includes('test')) continue;
    const lines = readFileSync(path.join(absoluteRoot, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const lineNumber = index + 1;
      const inUrl = new Set<string>();
      for (const match of line.matchAll(LITERAL_HELP_URL)) {
        const slug = match[1]!;
        inUrl.add(slug);
        problems.push({
          file,
          line: lineNumber,
          target: `?help=${slug}`,
          reason: `literal Help URL "?help=${slug}"; declare it in SPA_HELP_TARGETS`,
        });
      }
      if (quotedSlug === null) return;
      for (const match of line.matchAll(quotedSlug)) {
        const slug = match[2]!;
        if (inUrl.has(slug)) continue;
        problems.push({
          file,
          line: lineNumber,
          target: slug,
          reason: `literal Help slug "${slug}"; use a target from ${SPA_LINKS_FILE}`,
        });
      }
    });
  }

  return problems.sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line,
  );
}
