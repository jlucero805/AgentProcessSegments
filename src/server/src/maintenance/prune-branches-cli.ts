import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.js';
import { openExistingDb } from '../db.js';
import { RequestRepository } from '../requests/repository.js';
import {
  applyDeletions,
  classifyRemoteHeads,
  summarize,
  type BranchPruneEntry,
  type BranchPruneSummary,
  type CommandRunner,
} from './prune-branches.js';

export interface CliOptions {
  apply: boolean;
  repo: string | null;
  db: string | null;
  help: boolean;
}

export interface CliDeps {
  git?: CommandRunner;
  gh?: CommandRunner;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export function usage(): string {
  return [
    'Usage: npm run prune:branches -- [--dry-run] [--apply] [--repo DIR] [--db FILE]',
    '',
    'Inventories remote aps/*, impl/* and sbox/* heads, links them to request rows,',
    'and proves whether each is already contained in origin/main. Dry run by default;',
    'nothing is deleted without --apply.',
    '',
    '  --dry-run      print the classification table and JSON summary (default)',
    '  --apply        delete only terminal-linked heads proven merged; re-proves',
    '                 every branch immediately before a normal non-force delete',
    '  --repo DIR     git checkout to inspect (default: current directory)',
    '  --db FILE      SQLite database (default: APS_DB or the configured default)',
    '  --help, -h     show this text',
    '',
    'Safety: the database is always opened read-only. --apply refuses anything not',
    'linked to a done/dropped request, not proven an ancestor of origin/main, checked',
    'out locally, used by an open PR, or changed since classification. It never',
    'deletes main and never uses force or wildcards.',
  ].join('\n');
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    apply: false,
    repo: null,
    db: null,
    help: false,
  };
  let dryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--repo' || arg === '--db') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a path`);
      if (arg === '--repo') options.repo = path.resolve(value);
      else options.db = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (dryRun && options.apply) throw new Error('use either --dry-run or --apply, not both');
  return options;
}

function formatEntry(entry: BranchPruneEntry): string {
  const merged = entry.merged === null ? '?' : entry.merged ? 'merged' : 'unique';
  const unique = entry.uniqueCommits === null ? '?' : String(entry.uniqueCommits);
  const request =
    entry.requestId === null
      ? '-'
      : `${entry.requestId.slice(0, 8)}${entry.state ? ` (${entry.state})` : ''}`;
  return [
    entry.branch.padEnd(52),
    entry.sha.slice(0, 12),
    request.padEnd(20),
    merged.padEnd(7),
    unique.padStart(4),
    entry.decision.padEnd(12),
    entry.reason,
  ].join('  ');
}

export function formatOutput(summary: BranchPruneSummary): string {
  const header = [
    'branch'.padEnd(52),
    'sha'.padEnd(12),
    'request'.padEnd(20),
    'state'.padEnd(7),
    'uniq'.padStart(4),
    'decision'.padEnd(12),
    'reason',
  ].join('  ');
  const lines = [header, ...summary.entries.map(formatEntry), ''];
  return `${lines.join('\n')}\n${JSON.stringify(summary, null, 2)}\n`;
}

function requestMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function main(argv: string[] = process.argv.slice(2), deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr(`${requestMessage(error)}\n${usage()}\n`);
    return 1;
  }
  if (options.help) {
    stdout(`${usage()}\n`);
    return 0;
  }

  const repoPath = options.repo ?? process.cwd();
  const dbPath = options.db ?? loadConfig().dbPath;
  if (!existsSync(dbPath)) {
    stderr(`database not found: ${dbPath}\n`);
    return 1;
  }

  // This command never writes requests. Even --apply only deletes remote refs,
  // so the database is always opened read-only with no owner-only mode sweep.
  const db = openExistingDb(dbPath, { readonly: true, harden: false });
  db.pragma('busy_timeout = 5000');

  try {
    const hasRequests = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'requests'")
      .get();
    if (!hasRequests) {
      stderr(`${dbPath} has no requests table; is this the brain database?\n`);
      return 1;
    }

    const repository = new RequestRepository(db);
    const requests = repository.list().map((request) => ({
      id: request.id,
      state: request.state,
    }));

    let classified: Awaited<ReturnType<typeof classifyRemoteHeads>>;
    try {
      classified = await classifyRemoteHeads({
        repoPath,
        requests,
        ...(deps.git ? { git: deps.git } : {}),
      });
    } catch (error) {
      stderr(`${requestMessage(error)}\n`);
      return 1;
    }

    let entries = classified.entries;
    let deleted: BranchPruneSummary['deleted'] = [];
    if (options.apply) {
      const applied = await applyDeletions({
        repoPath,
        mainSha: classified.mainSha,
        entries,
        getRequest: (id) => {
          const row = repository.get(id);
          return row ? { id: row.id, state: row.state } : null;
        },
        ...(deps.git ? { git: deps.git } : {}),
        ...(deps.gh ? { gh: deps.gh } : {}),
      });
      entries = applied.entries;
      deleted = applied.deleted;
    }

    const summary = summarize(options.apply ? 'apply' : 'dry-run', classified.mainSha, entries, deleted);
    stdout(formatOutput(summary));
    return entries.some((entry) => entry.decision === 'error') ? 1 : 0;
  } finally {
    db.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
