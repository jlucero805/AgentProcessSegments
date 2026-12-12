// Static contract for the screenshot capture's UI locators.
//
// scripts/screenshots.mjs drives the mounted SPA through data-testid hooks and
// Help data-slugs. Only a real browser run proves those locators still resolve
// to one visible element, so merged UI changes could break the capture while
// npm run test:e2e-env stayed green. These checks keep the structural
// expectations in source instead: exact test-id matchers only, one owning
// component module per hook, dialog scoping where a hook has more than one
// host, the request drawer's harness-terminal thread with its phase and view
// literals, and the exact board lanes. They are a proxy for the mounted DOM,
// not a replacement for a capture.
//
// The checks take source text, not files, so tests can feed them fixtures and
// the integration test can feed the real tree without a build or a browser.
const TESTID_MATCHER = /data-testid\s*([\^$*]?=)\s*"([^"]*)"/g;
const DATA_SLUG_MATCHER = /data-slug\s*=\s*"([^"]*)"/g;

// The existing hook guard already requires this many distinct test ids.
export const CAPTURE_HOOK_FLOOR = 18;

// Hooks that can appear in more than one mounted host, and the parent scope the
// capture must use so the selector cannot bind to the other host.
export const SCOPED_TESTIDS = Object.freeze({
  // ClarifyChat is both the cell-wizard dialog body and the request drawer's
  // unavailable/busy fallback.
  'chat-panel': '[role="dialog"] ',
});

// The component module that must own each named family. A hook moving to a
// second module is a failure on its own; this pins the families the capture
// relies on by route.
export const EXPECTED_OWNERS = Object.freeze({
  'master-detail': 'MasterDetail.tsx',
  'master-title': 'MasterDetail.tsx',
  'master-policy': 'MasterDetail.tsx',
  'master-chat': 'MasterDetail.tsx',
  'master-chat-body': 'MasterDetail.tsx',
  'master-schedule': 'MasterDetail.tsx',
  'master-cron-loop': 'MasterDetail.tsx',
  'kb-page': 'KbEntries.tsx',
  'kb-entry': 'KbEntries.tsx',
  'kb-article': 'KbEntries.tsx',
  'help-dialog': 'HelpPanel.tsx',
  'help-article': 'HelpPanel.tsx',
  'request-detail': 'RequestDetail.tsx',
  'request-title': 'RequestDetail.tsx',
  'request-harness-terminal': 'RequestHarnessTerminal.tsx',
  sidebar: 'App.tsx',
  'nav-terminal': 'App.tsx',
  'terminal-panel': 'TerminalPanel.tsx',
});

// Board.tsx builds the lane and handle ids from a template; these literals are
// the only two column-* families the app may define.
const BOARD_LANE_TEMPLATE = 'data-testid={`column-${column}`}';
const BOARD_HANDLE_TEMPLATE = 'data-testid={`column-handle-${column}`}';

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function basename(file) {
  return file.split(/[\\/]/).pop();
}

// Find the end of the first JSX element at `start`, ignoring nested elements
// inside attribute expressions. Returns -1 when the tag is unterminated.
function jsxElementEnd(source, start) {
  let depth = 0;
  for (let index = start; index < source.length - 1; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '/' && source[index + 1] === '>' && depth === 0) return index + 2;
  }
  return -1;
}

// Find the closing brace of the expression that starts at `start`.
function expressionEnd(source, start) {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The values the capture waits on for one attribute of the harness terminal,
 * with the capture line that names each value.
 */
export function captureThreadAttributeValues(captureSource, attribute) {
  const matcher = new RegExp(
    `\\[data-testid="request-harness-terminal"\\]\\[data-${attribute}="([^"]+)"\\]`,
    'g',
  );
  return [...captureSource.matchAll(matcher)].map((match) => ({
    value: match[1],
    line: lineOf(captureSource, match.index),
  }));
}

/** The `type Phase` string-literal union, or null when it is absent. */
export function phaseUnion(source) {
  const declaration = source.match(/\btype\s+Phase\s*=\s*([^;]+);/);
  if (!declaration) return null;
  return new Set([...declaration[1].matchAll(/(['"])([^'"]+)\1/g)].map((match) => match[2]));
}

/** The string literals in the component's `data-view={...}` expression, or null. */
export function viewLiterals(source) {
  const start = source.indexOf('data-view={');
  if (start === -1) return null;
  const open = source.indexOf('{', start);
  const end = expressionEnd(source, open);
  if (end === -1) return null;
  const expression = source.slice(open + 1, end);
  return new Set([...expression.matchAll(/(['"])([^'"]+)\1/g)].map((match) => match[2]));
}

function productionModules(modules) {
  return modules.filter(({ file }) => !/\.test\.tsx$/.test(file));
}

/** The distinct exact data-testid hooks the capture waits on. */
export function captureHooks(captureSource) {
  const hooks = new Set();
  for (const match of captureSource.matchAll(TESTID_MATCHER)) {
    const [, operator, value] = match;
    if (operator === '=' && !value.includes('${')) hooks.add(value);
  }
  return hooks;
}

/**
 * Prove every capture matcher is exact and every hook with more than one host
 * is scoped, and that extraction still sees the whole contract.
 *
 * @param {string} captureSource
 * @param {string} [sourceLabel]
 */
export function captureLocatorProblems(captureSource, sourceLabel = 'screenshots.mjs') {
  const problems = [];

  for (const match of captureSource.matchAll(TESTID_MATCHER)) {
    const [selector, operator] = match;
    if (operator === '=') continue;
    problems.push(
      `${sourceLabel}:${lineOf(captureSource, match.index)}: ${selector} matches a family; ` +
        'name the exact ids or scope the selector to a parent element',
    );
  }

  for (const [hook, scope] of Object.entries(SCOPED_TESTIDS)) {
    const needle = `[data-testid="${hook}"]`;
    let index = captureSource.indexOf(needle);
    while (index !== -1) {
      if (!captureSource.slice(0, index).endsWith(scope)) {
        problems.push(
          `${sourceLabel}:${lineOf(captureSource, index)}: ${needle} exists in more than one ` +
            `mounted host; scope it with ${scope.trim()}`,
        );
      }
      index = captureSource.indexOf(needle, index + needle.length);
    }
  }

  const hooks = captureHooks(captureSource);
  if (hooks.size < CAPTURE_HOOK_FLOOR) {
    problems.push(
      `${sourceLabel}: found ${hooks.size} distinct data-testid hooks; expected at least ` +
        `${CAPTURE_HOOK_FLOOR}. The checks must see every capture selector, not an allowlist.`,
    );
  }
  if (![...captureSource.matchAll(DATA_SLUG_MATCHER)].some((match) => match[1].length > 0)) {
    problems.push(`${sourceLabel}: no data-slug selector was found; expected at least one`);
  }

  return problems;
}

/**
 * Prove each hook has exactly one owning production module and that the named
 * families stay with the component the capture assumes.
 */
export function hookOwnershipProblems(hooks, modules) {
  const problems = [];
  const production = productionModules(modules);

  for (const hook of [...hooks].sort()) {
    const owners = production
      .filter(
        ({ source }) =>
          source.includes(`data-testid="${hook}"`) || source.includes(`testId="${hook}"`),
      )
      .map(({ file }) => file);

    if (owners.length === 0) {
      problems.push(
        `data-testid "${hook}" is not defined by any production module; ` +
          'add the attribute or update the capture',
      );
      continue;
    }
    if (owners.length > 1) {
      problems.push(
        `data-testid "${hook}" is defined by ${owners.length} production modules ` +
          `(${owners.join(', ')}); keep one owner or scope the capture selector`,
      );
      continue;
    }

    const expected = EXPECTED_OWNERS[hook];
    if (expected && basename(owners[0]) !== expected) {
      problems.push(
        `data-testid "${hook}" is owned by ${owners[0]} but the capture expects ` +
          `${expected}; move the hook back or update the capture contract`,
      );
    }
  }

  return problems;
}

/**
 * Prove the request drawer still renders the harness terminal with a transcript
 * toggle, and keeps the plain chat panel only as its fallback.
 */
export function requestThreadProblems(modules) {
  const problems = [];
  const detail = modules.find(({ file }) => basename(file) === 'RequestDetail.tsx');
  const terminal = modules.find(({ file }) => basename(file) === 'RequestHarnessTerminal.tsx');

  if (!detail) {
    problems.push('RequestDetail.tsx is missing; the capture contract cannot resolve the thread');
  } else {
    const tagStart = detail.source.indexOf('<RequestHarnessTerminal');
    const tagEnd = tagStart === -1 ? -1 : jsxElementEnd(detail.source, tagStart);
    if (tagStart === -1) {
      problems.push(
        'RequestDetail.tsx must render <RequestHarnessTerminal>; the capture waits on its test id',
      );
    } else {
      const tag = detail.source.slice(tagStart, tagEnd === -1 ? detail.source.length : tagEnd);
      if (!/transcript=\{\s*transcript\s*\}/.test(tag)) {
        problems.push(
          'RequestDetail.tsx must pass transcript={transcript} to RequestHarnessTerminal; ' +
            'without it the capture toggle never renders',
        );
      }
      const limit = tagEnd === -1 ? detail.source.length : tagEnd;
      let clarify = detail.source.indexOf('<ClarifyChat');
      while (clarify !== -1) {
        if (clarify < tagStart || clarify >= limit) {
          problems.push(
            `RequestDetail.tsx:${lineOf(detail.source, clarify)}: <ClarifyChat> must render only ` +
              'as the RequestHarnessTerminal fallback, never as the drawer thread',
          );
        }
        clarify = detail.source.indexOf('<ClarifyChat', clarify + 1);
      }
    }
    if (detail.source.includes('data-testid="chat-panel"')) {
      problems.push(
        'RequestDetail.tsx must not define data-testid="chat-panel"; the drawer thread is the ' +
          'harness terminal',
      );
    }
  }

  if (!terminal) {
    problems.push(
      'RequestHarnessTerminal.tsx is missing; the capture contract cannot resolve the thread',
    );
    return problems;
  }

  if (!terminal.source.includes('data-testid="request-harness-terminal"')) {
    problems.push('RequestHarnessTerminal.tsx must define data-testid="request-harness-terminal"');
  }
  if (!/data-phase=\{phase\}/.test(terminal.source)) {
    problems.push(
      'RequestHarnessTerminal.tsx must expose data-phase={phase}; the capture waits for exited',
    );
  }

  const gate = terminal.source.indexOf('{transcript ? (');
  if (gate === -1) {
    problems.push(
      'RequestHarnessTerminal.tsx must gate the transcript toggle on `{transcript ? (`',
    );
    return problems;
  }
  const gateEnd = terminal.source.indexOf(') : null}', gate);
  const gated = terminal.source.slice(gate, gateEnd === -1 ? terminal.source.length : gateEnd);
  if (!gated.includes('data-testid="request-transcript-toggle"')) {
    problems.push(
      'RequestHarnessTerminal.tsx must render data-testid="request-transcript-toggle" inside ' +
        'the transcript gate',
    );
  }
  if (!gated.includes('aria-pressed=')) {
    problems.push(
      'RequestHarnessTerminal.tsx must expose aria-pressed on request-transcript-toggle; ' +
        'the capture reads it before and after the click',
    );
  }

  return problems;
}

/**
 * Prove the capture's request-thread phase and view waits still name values the
 * harness terminal can render. The checks above prove the hooks exist; these
 * prove the literal states the browser run waits for are real.
 */
export function requestThreadValueProblems(captureSource, modules) {
  const problems = [];
  const terminal = modules.find(({ file }) => basename(file) === 'RequestHarnessTerminal.tsx');
  if (!terminal) return problems;

  const phases = captureThreadAttributeValues(captureSource, 'phase');
  if (phases.length > 0) {
    const union = phaseUnion(terminal.source);
    if (union === null) {
      problems.push(
        'RequestHarnessTerminal.tsx must declare `type Phase = ...`; the capture waits on ' +
          `data-phase="${phases[0].value}"`,
      );
    } else {
      for (const { value, line } of phases) {
        if (!union.has(value)) {
          problems.push(
            `screenshots.mjs:${line}: data-phase="${value}" is not a RequestHarnessTerminal Phase ` +
              `(${[...union].join(', ')}); update the capture or the phase union`,
          );
        }
      }
    }
  }

  const views = captureThreadAttributeValues(captureSource, 'view');
  if (views.length > 0) {
    const literals = viewLiterals(terminal.source);
    if (literals === null) {
      problems.push(
        'RequestHarnessTerminal.tsx must expose data-view={...}; the capture waits on data-view',
      );
    } else {
      for (const { value, line } of views) {
        if (!literals.has(value)) {
          problems.push(
            `screenshots.mjs:${line}: data-view="${value}" is not a RequestHarnessTerminal ` +
              `data-view literal (${[...literals].join(', ')}); update the capture or the component`,
          );
        }
      }
    }
  }

  return problems;
}

/**
 * Prove the capture waits on the exact COLUMNS lanes and that Board defines the
 * lane and drag-handle templates separately.
 */
export function boardColumnProblems({ columns, laneIds, laneSelector, modules }) {
  const problems = [];
  const expectedSelector = columns.map((lane) => `[data-testid="column-${lane}"]`).join(', ');

  if (laneSelector !== expectedSelector) {
    problems.push(
      `board-columns.mjs must name every COLUMNS lane exactly once; expected ` +
        `"${expectedSelector}", got "${laneSelector}"`,
    );
  }
  if (/[\^*]=|:not\(|column-handle/.test(laneSelector)) {
    problems.push(
      `board-columns.mjs selector "${laneSelector}" can match a handle or sibling family; ` +
        'use exact lane ids only',
    );
  }
  if (new Set(laneIds).size !== laneIds.length) {
    problems.push('board-columns.mjs lists the same lane more than once');
  }
  const sortedLanes = [...new Set(laneIds)].sort().join(',');
  const sortedColumns = [...new Set(columns)].sort().join(',');
  if (sortedLanes !== sortedColumns) {
    problems.push(
      `board-columns.mjs lanes (${laneIds.join(', ')}) differ from the app COLUMNS ` +
        `(${columns.join(', ')})`,
    );
  }

  const board = modules.find(({ file }) => basename(file) === 'Board.tsx');
  if (!board) {
    problems.push('Board.tsx is missing; the capture contract cannot resolve the board lanes');
    return problems;
  }
  if (!board.source.includes(BOARD_LANE_TEMPLATE)) {
    problems.push(`Board.tsx must define ${BOARD_LANE_TEMPLATE}`);
  }
  if (!board.source.includes(BOARD_HANDLE_TEMPLATE)) {
    problems.push(
      `Board.tsx must keep the drag handle on its own test id (${BOARD_HANDLE_TEMPLATE}); ` +
        'the lane wait must never count it',
    );
  }
  for (const lane of laneIds) {
    if (lane.startsWith('column-')) {
      problems.push(`board lane "${lane}" collides with the column-* test-id family`);
    }
  }

  return problems;
}

/**
 * Collect every problem with the capture's mounted-UI contract.
 *
 * @param {object} options
 * @param {string} options.captureSource scripts/screenshots.mjs source.
 * @param {Array<{ file: string, source: string }>} options.modules Production
 *   src/web/src modules, filtered to non-test .tsx files by the caller.
 * @param {string[]} options.columns The app's COLUMNS lane ids.
 * @param {string[]} options.laneIds BOARD_COLUMN_LANES.
 * @param {string} options.laneSelector BOARD_COLUMN_SELECTOR.
 * @returns {string[]} Problems; empty means the contract holds.
 */
export function collectScreenshotContractProblems({
  captureSource,
  modules,
  columns,
  laneIds,
  laneSelector,
}) {
  return [
    ...captureLocatorProblems(captureSource),
    ...hookOwnershipProblems(captureHooks(captureSource), modules),
    ...requestThreadProblems(modules),
    ...requestThreadValueProblems(captureSource, modules),
    ...boardColumnProblems({ columns, laneIds, laneSelector, modules }),
  ];
}
