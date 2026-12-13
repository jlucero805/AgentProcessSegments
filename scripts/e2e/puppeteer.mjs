// Browser-free Puppeteer policy for the proof scripts.
//
// scripts/screenshots.mjs rewrites committed images and scripts/ui-smoke.mjs is
// the real-browser SPA check, so a run without Puppeteer must fail instead of
// reporting success. Keeping the decision here lets
// scripts/e2e/puppeteer.test.mjs prove every branch without a browser, a network
// call, or a real `node_modules` install.
import { statSync } from 'node:fs';

export const ALLOW_MISSING_PUPPETEER = '--allow-missing-puppeteer';
export const CHECK_UNCHANGED = '--check-unchanged';
export const ACCEPT_ENVIRONMENT_CHANGE = '--accept-environment-change';
export const OUTPUT_DIR = '--output-dir';
export const CHROME_ARCHIVE_REVISION = '--chrome-archive-revision';
export const CHROME_ARCHIVE_SHA256 = '--chrome-archive-sha256';

const SCREENSHOTS_PROFILE = {
  name: 'screenshots',
  usage:
    'usage: node scripts/screenshots.mjs [--allow-missing-puppeteer] [--check-unchanged] ' +
    '[--output-dir=<absolute path outside the repo>] [--accept-environment-change] ' +
    '[--chrome-archive-revision=<digits>] [--chrome-archive-sha256=<64 lowercase hex>]',
  missingHeadline:
    'screenshots: puppeteer is not installed, so the screenshots were NOT refreshed:',
  skipHeadline: 'screenshots: SKIPPED - puppeteer is not installed, so nothing was captured.',
  skipAction: 'the capture',
  skipTail: ['  the committed images stay stale until the capture runs with puppeteer installed.'],
  listOutputs: true,
  flags: Object.freeze({
    [ALLOW_MISSING_PUPPETEER]: 'allowMissing',
    [CHECK_UNCHANGED]: 'checkUnchanged',
    [ACCEPT_ENVIRONMENT_CHANGE]: 'acceptEnvironmentChange',
  }),
  valueFlags: Object.freeze({
    [OUTPUT_DIR]: 'outputDir',
    [CHROME_ARCHIVE_REVISION]: 'chromeArchiveRevision',
    [CHROME_ARCHIVE_SHA256]: 'chromeArchiveSha256',
  }),
};

const UI_SMOKE_PROFILE = {
  name: 'ui smoke',
  usage: 'usage: node scripts/ui-smoke.mjs [--allow-missing-puppeteer]',
  missingHeadline: 'ui smoke: puppeteer is not installed, so the UI smoke did NOT run.',
  skipHeadline: 'ui smoke: SKIPPED - puppeteer is not installed, so nothing was run.',
  skipAction: 'the smoke',
  skipTail: ['  no browser was launched and no UI checks ran; this skip is not a pass.'],
  listOutputs: false,
  flags: Object.freeze({
    [ALLOW_MISSING_PUPPETEER]: 'allowMissing',
  }),
};

function usageError(profile, line) {
  return { ok: false, exitCode: 1, lines: [`${profile.name}: ${line}; ${profile.usage}`] };
}

/**
 * Accept only the flags in the profile, each at most once and in any order.
 * Anything else is a typo, which must fail loudly rather than degrade into a
 * skipped or wrong-mode run.
 */
function parseGuardArgs(argv, profile) {
  const parsed = {
    allowMissing: false,
    checkUnchanged: false,
    acceptEnvironmentChange: false,
    outputDir: null,
    chromeArchiveRevision: null,
    chromeArchiveSha256: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const field = profile.flags?.[arg];
    if (field !== undefined) {
      if (parsed[field]) return usageError(profile, `${arg} given more than once`);
      parsed[field] = true;
      continue;
    }

    const equals = arg.indexOf('=');
    if (equals > 0) {
      const name = arg.slice(0, equals);
      const value = arg.slice(equals + 1);
      const valueField = profile.valueFlags?.[name];
      if (valueField === undefined) return usageError(profile, `unknown argument "${name}"`);
      if (parsed[valueField] !== null) {
        return usageError(profile, `${name} given more than once`);
      }
      if (value === '') return usageError(profile, `${name} requires a value`);
      parsed[valueField] = value;
      continue;
    }

    if (profile.valueFlags?.[arg] !== undefined) {
      return usageError(profile, `${arg} requires a value in the form ${arg}=<value>`);
    }
    return usageError(profile, `unknown argument "${arg}"`);
  }

  const hasArchiveValue =
    parsed.chromeArchiveRevision !== null || parsed.chromeArchiveSha256 !== null;
  if (hasArchiveValue && !parsed.acceptEnvironmentChange) {
    return usageError(
      profile,
      `${CHROME_ARCHIVE_REVISION} and ${CHROME_ARCHIVE_SHA256} require ${ACCEPT_ENVIRONMENT_CHANGE}`,
    );
  }
  if (
    (parsed.chromeArchiveRevision === null) !==
    (parsed.chromeArchiveSha256 === null)
  ) {
    return usageError(
      profile,
      `${CHROME_ARCHIVE_REVISION} and ${CHROME_ARCHIVE_SHA256} must be given together`,
    );
  }

  // The verification output is throwaway: it cannot rewrite the approved
  // environment record, and comparing it with the committed baseline is a
  // different mode. Keep each mode one clear thing.
  if (parsed.outputDir !== null && parsed.acceptEnvironmentChange) {
    return usageError(
      profile,
      `${OUTPUT_DIR} cannot be combined with ${ACCEPT_ENVIRONMENT_CHANGE}`,
    );
  }
  if (parsed.outputDir !== null && parsed.checkUnchanged) {
    return usageError(profile, `${OUTPUT_DIR} cannot be combined with ${CHECK_UNCHANGED}`);
  }

  // One mode verifies without writing, the other deliberately rewrites every
  // image; asking for both is a mistake, not a preference.
  if (
    profile.flags?.[ACCEPT_ENVIRONMENT_CHANGE] &&
    profile.flags?.[CHECK_UNCHANGED] &&
    parsed.acceptEnvironmentChange &&
    parsed.checkUnchanged
  ) {
    return usageError(
      profile,
      `${ACCEPT_ENVIRONMENT_CHANGE} cannot be combined with ${CHECK_UNCHANGED}`,
    );
  }
  return { ok: true, ...parsed };
}

export function parseScreenshotArgs(argv) {
  return parseGuardArgs(argv, SCREENSHOTS_PROFILE);
}

/**
 * A missing transitive dependency inside an installed Puppeteer raises the same
 * ERR_MODULE_NOT_FOUND code, so the message must name the package itself.
 */
function isMissingPuppeteer(error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') return false;
  return /Cannot find (package|module) 'puppeteer'/.test(error?.message ?? '');
}

export async function classifyPuppeteerLoad(load = () => import('puppeteer')) {
  try {
    const loaded = await load();
    return { ok: true, puppeteer: loaded?.default ?? loaded };
  } catch (error) {
    return { ok: false, missing: isMissingPuppeteer(error), error };
  }
}

function describeOutput({ label, file }, stat) {
  try {
    return `  ${label}: unchanged since ${new Date(stat(file).mtimeMs).toISOString()}`;
  } catch {
    return `  ${label}: not present`;
  }
}

/**
 * Explain a missing Puppeteer. Without the opt-out flag this fails the run;
 * with it the run is skipped, but the current outputs are printed so a stale
 * result cannot be mistaken for a fresh one.
 */
const DEFAULT_INSTALL_HINT = 'npx puppeteer browsers install chrome';

function describeMissing({
  profile,
  allowMissing,
  outputs = [],
  stat = statSync,
  installHint = DEFAULT_INSTALL_HINT,
}) {
  if (!allowMissing) {
    return {
      ok: false,
      exitCode: 1,
      lines: [
        profile.missingHeadline,
        ...(profile.listOutputs
          ? outputs.map(({ label }) => `  ${label}: not refreshed`)
          : []),
        '  install it (optional dev tool, not a project dependency):',
        '    npm install --no-save puppeteer',
        `    ${installHint}`,
        `  to skip ${profile.skipAction} on purpose, rerun with ${ALLOW_MISSING_PUPPETEER}`,
      ],
    };
  }
  return {
    ok: false,
    exitCode: 0,
    lines: [
      profile.skipHeadline,
      ...(profile.listOutputs ? outputs.map((output) => describeOutput(output, stat)) : []),
      ...profile.skipTail,
    ],
  };
}

export function describeMissingPuppeteer({
  allowMissing,
  outputs,
  stat = statSync,
  installHint = DEFAULT_INSTALL_HINT,
}) {
  return describeMissing({
    profile: SCREENSHOTS_PROFILE,
    allowMissing,
    outputs,
    stat,
    installHint,
  });
}

function describeBrokenPuppeteer(profile, error, installHint = DEFAULT_INSTALL_HINT) {
  return {
    ok: false,
    exitCode: 1,
    lines: [
      `${profile.name}: puppeteer is installed but failed to load: ${error?.message ?? error}`,
      '  fix or reinstall it:',
      '    npm install --no-save puppeteer',
      `    ${installHint}`,
    ],
  };
}

/**
 * Parse args (unless an already-validated `parsed` result is supplied), then
 * load Puppeteer, then decide: run, skip loudly, or fail.
 *
 * `parsed` is a parseScreenshotArgs() result. Supplying it keeps the capture to
 * one interpretation of argv instead of parsing the same flags twice; a failed
 * parse is returned unchanged and never reaches the loader. When both are
 * given, `parsed` wins.
 *
 * Returns { ok: true, puppeteer, allowMissing, checkUnchanged,
 * acceptEnvironmentChange, outputDir, chromeArchiveRevision,
 * chromeArchiveSha256 } or { ok: false, exitCode, lines }.
 */
export async function resolvePuppeteer({
  argv,
  parsed,
  outputs = [],
  load,
  stat = statSync,
  profile = SCREENSHOTS_PROFILE,
  installHint = DEFAULT_INSTALL_HINT,
}) {
  const args = parsed ?? parseGuardArgs(argv, profile);
  if (!args.ok) return args;

  const loaded = await classifyPuppeteerLoad(load);
  if (loaded.ok) {
    // Spread the whole parse so a new flag cannot be dropped here again.
    return { ...args, puppeteer: loaded.puppeteer };
  }
  if (!loaded.missing) return describeBrokenPuppeteer(profile, loaded.error, installHint);
  return describeMissing({
    profile,
    allowMissing: args.allowMissing,
    outputs,
    stat,
    installHint,
  });
}

export async function resolveUiSmokePuppeteer({ argv, load }) {
  return resolvePuppeteer({ argv, outputs: [], load, profile: UI_SMOKE_PROFILE });
}
