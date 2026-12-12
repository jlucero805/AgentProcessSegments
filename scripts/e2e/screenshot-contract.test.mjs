// Unit tests for the static capture contract. Each rule is fed a synthetic
// drift so the checker is proven to bite, and each accepted variant (a hook
// repeated inside one module, a dialog-scoped hook, an all-good fixture) is
// proven not to be a false positive. The real tree is checked separately in
// scripts/screenshots.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CAPTURE_HOOK_FLOOR,
  boardColumnProblems,
  captureHooks,
  captureLocatorProblems,
  captureThreadAttributeValues,
  collectScreenshotContractProblems,
  hookOwnershipProblems,
  requestThreadProblems,
  requestThreadValueProblems,
} from './screenshot-contract.mjs';

const LANES = ['intake', 'review'];
const LANE_SELECTOR = LANES.map((lane) => `[data-testid="column-${lane}"]`).join(', ');

const HOOKS = [
  'sidebar',
  'nav-terminal',
  'master-detail',
  'master-title',
  'master-cron-loop',
  'kb-page',
  'kb-entry',
  'kb-article',
  'help-dialog',
  'help-article',
  'request-detail',
  'request-title',
  'request-harness-terminal',
  'terminal-panel',
  'usage-page',
  'scorecards-page',
  'skills-page',
  'config-heading',
];

function wait(selector) {
  return `  await page.waitForSelector('${selector}');`;
}

function captureSource(hooks = HOOKS) {
  return [
    "const HELP_SLUG = 'getting-started';",
    `  await page.waitForSelector(BOARD_COLUMN_SELECTOR);`,
    ...hooks.map((hook) => wait(`[data-testid="${hook}"]`)),
    wait('[role="dialog"] [data-testid="chat-panel"]'),
    wait('[data-testid="request-harness-terminal"][data-phase="exited"]'),
    wait('[data-testid="request-harness-terminal"][data-view="transcript"]'),
    wait('${HELP_ARTICLE}[data-slug="${HELP_SLUG}"]'),
  ].join('\n');
}

const DETAIL = [
  "import { ClarifyChat } from './ClarifyChat';",
  "import { RequestHarnessTerminal } from './RequestHarnessTerminal';",
  'export function RequestDetail() {',
  '  return (',
  '    <RequestHarnessTerminal',
  '      requestId={id}',
  '      transcript={transcript}',
  '      fallback={<ClarifyChat requestId={id} />}',
  '    />',
  '  );',
  '}',
].join('\n');

const TERMINAL = [
  "type Phase = 'loading' | 'ready' | 'busy' | 'unavailable' | 'error' | 'closed' | 'exited';",
  'export function RequestHarnessTerminal({ transcript }) {',
  '  return (',
  '    <section',
  '      data-testid="request-harness-terminal"',
  '      data-phase={phase}',
  "      data-view={transcriptView ? 'transcript' : 'terminal'}",
  '    >',
  '      {transcript ? (',
  '        <Button data-testid="request-transcript-toggle" aria-pressed={showTranscript} />',
  '      ) : null}',
  '    </section>',
  '  );',
  '}',
].join('\n');

function modulesWith({ detail = DETAIL, terminal = TERMINAL, extra = [] } = {}) {
  const modules = [
    { file: 'App.tsx', source: 'data-testid="sidebar"\ndata-testid="nav-terminal"' },
    {
      file: 'MasterDetail.tsx',
      source: [
        'data-testid="master-detail"',
        'data-testid="master-title"',
        'testId="master-cron-loop"',
      ].join('\n'),
    },
    {
      file: 'KbEntries.tsx',
      source: ['kb-page', 'kb-entry', 'kb-article'].map((hook) => `data-testid="${hook}"`).join('\n'),
    },
    {
      file: 'HelpPanel.tsx',
      source: ['help-dialog', 'help-article'].map((hook) => `data-testid="${hook}"`).join('\n'),
    },
    {
      file: 'RequestDetail.tsx',
      source: `${detail}\ndata-testid="request-detail"\ndata-testid="request-title"`,
    },
    { file: 'RequestHarnessTerminal.tsx', source: terminal },
    { file: 'TerminalPanel.tsx', source: 'data-testid="terminal-panel"' },
    {
      file: 'Board.tsx',
      source:
        'data-testid={`column-${column}`}\ndata-testid={`column-handle-${column}`}',
    },
    { file: 'ClarifyChat.tsx', source: 'data-testid="chat-panel"' },
    { file: 'UsagePage.tsx', source: 'data-testid="usage-page"' },
    { file: 'ScorecardsPage.tsx', source: 'data-testid="scorecards-page"' },
    { file: 'SkillsPage.tsx', source: 'data-testid="skills-page"' },
    { file: 'ConfigPage.tsx', source: 'data-testid="config-heading"' },
    ...extra,
  ];
  return modules;
}

function board(options = {}) {
  return {
    columns: LANES,
    laneIds: LANES,
    laneSelector: LANE_SELECTOR,
    modules: modulesWith(options).filter(({ file }) => file === 'Board.tsx'),
    ...options,
  };
}

test('captures an exact hook from a literal selector', () => {
  const hooks = captureHooks(
    "await page.waitForSelector('[data-testid=\"request-card\"][data-request-id=\"${id}\"]');",
  );
  assert.deepEqual([...hooks], ['request-card']);
});

test('rejects prefix, suffix, and substring test-id matchers with a line number', () => {
  for (const operator of ['^=', '$=', '*=']) {
    const source = `${captureSource()}\n${wait(`[data-testid${operator}"column-"]`)}`;
    const problems = captureLocatorProblems(source);
    assert.ok(
      problems.some((problem) => problem.includes(`data-testid${operator}`)),
      `expected ${operator} to be reported: ${problems.join('; ')}`,
    );
    assert.ok(problems.some((problem) => /^screenshots\.mjs:\d+:/.test(problem)));
  }
});

test('accepts exact, interpolated-exact, dialog-scoped, and non-testid id selectors', () => {
  const source = `${captureSource()}\n${wait(
    '[data-testid="request-card"][data-request-id="${id}"]',
  )}\n${wait('svg[id^="help-mermaid-"]')}`;
  assert.deepEqual(captureLocatorProblems(source), []);
});

test('reports a hook that is not scoped to its dialog host', () => {
  const unscoped = captureSource().replace(
    '[role="dialog"] [data-testid="chat-panel"]',
    '[data-testid="chat-panel"]',
  );
  const problems = captureLocatorProblems(unscoped);
  assert.ok(problems.some((problem) => problem.includes('chat-panel')));
  assert.ok(problems.some((problem) => problem.includes('[role="dialog"]')));
});

test('reports an extraction floor breach and a missing Help slug', () => {
  // chat-panel is also a hook, so drop three named hooks to fall below the floor.
  const sparse = captureSource(HOOKS.slice(0, CAPTURE_HOOK_FLOOR - 3)).replace(
    /\n\s*await page\.waitForSelector\('\$\{HELP_ARTICLE\}.*$/,
    '',
  );
  const problems = captureLocatorProblems(sparse);
  assert.ok(problems.some((problem) => problem.includes('distinct data-testid hooks')));
  assert.ok(problems.some((problem) => problem.includes('data-slug')));
});

test('accepts a hook repeated inside one module', () => {
  const modules = [
    {
      file: 'MasterDetail.tsx',
      source: 'data-testid="master-detail"\ndata-testid="master-detail"',
    },
  ];
  assert.deepEqual(hookOwnershipProblems(new Set(['master-detail']), modules), []);
});

test('reports a hook defined by two modules and names both', () => {
  const modules = [
    { file: 'MasterDetail.tsx', source: 'data-testid="master-detail"' },
    { file: 'Board.tsx', source: 'data-testid="master-detail"' },
  ];
  const problems = hookOwnershipProblems(new Set(['master-detail']), modules);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /2 production modules/);
  assert.match(problems[0], /MasterDetail\.tsx/);
  assert.match(problems[0], /Board\.tsx/);
});

test('reports an unknown hook and ignores test files', () => {
  const modules = [{ file: 'App.test.tsx', source: 'data-testid="ghost"' }];
  const problems = hookOwnershipProblems(new Set(['ghost']), modules);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /not defined by any production module/);
});

test('reports a named family owned by the wrong module', () => {
  const modules = [
    { file: 'KbEntries.tsx', source: 'data-testid="help-dialog"' },
    { file: 'HelpPanel.tsx', source: 'data-testid="help-article"' },
  ];
  const problems = hookOwnershipProblems(new Set(['help-dialog']), modules);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /HelpPanel\.tsx/);
});

test('accepts the harness-terminal thread and its transcript toggle', () => {
  assert.deepEqual(requestThreadProblems(modulesWith()), []);
});

test('reports the thread when the drawer stops rendering the harness terminal', () => {
  const withoutTerminal = DETAIL.replace(/<RequestHarnessTerminal[\s\S]*?\n {4}\/>/, '');
  const problems = requestThreadProblems(modulesWith({ detail: withoutTerminal }));
  assert.ok(problems.some((problem) => problem.includes('<RequestHarnessTerminal>')));
});

test('reports a ClarifyChat mounted outside the harness-terminal fallback', () => {
  const problems = requestThreadProblems(
    modulesWith({ detail: `${DETAIL}\n<ClarifyChat requestId={id} />` }),
  );
  assert.ok(
    problems.some(
      (problem) => problem.includes('<ClarifyChat>') && problem.includes('fallback'),
    ),
    `expected a direct ClarifyChat mount to be reported: ${problems.join('; ')}`,
  );
});

test('reports the thread when the transcript prop disappears', () => {
  const problems = requestThreadProblems(
    modulesWith({ detail: DETAIL.replace('      transcript={transcript}\n', '') }),
  );
  assert.ok(problems.some((problem) => problem.includes('transcript={transcript}')));
});

test('reports a drawer that defines the plain chat panel', () => {
  const problems = requestThreadProblems(
    modulesWith({ detail: `${DETAIL}\ndata-testid="chat-panel"` }),
  );
  assert.ok(problems.some((problem) => problem.includes('chat-panel')));
});

test('reports each missing harness-terminal wire', () => {
  const variants = [
    ['request-harness-terminal', TERMINAL.replace('data-testid="request-harness-terminal"', '')],
    ['data-phase', TERMINAL.replace('data-phase={phase}', '')],
    ['{transcript ? (', TERMINAL.replace('{transcript ? (', '{true ? (')],
    [
      'request-transcript-toggle',
      TERMINAL.replace('data-testid="request-transcript-toggle"', ''),
    ],
    ['aria-pressed', TERMINAL.replace('aria-pressed={showTranscript}', '')],
  ];
  for (const [needle, terminal] of variants) {
    const problems = requestThreadProblems(modulesWith({ terminal }));
    assert.ok(
      problems.some((problem) => problem.includes(needle)),
      `expected ${needle} to be reported: ${problems.join('; ')}`,
    );
  }
});

test('extracts the capture thread phase and view values with their lines', () => {
  const phases = captureThreadAttributeValues(captureSource(), 'phase');
  const views = captureThreadAttributeValues(captureSource(), 'view');
  assert.deepEqual(
    phases.map(({ value }) => value),
    ['exited'],
  );
  assert.deepEqual(
    views.map(({ value }) => value),
    ['transcript'],
  );
  assert.ok(phases[0].line > 0 && views[0].line > 0);
});

test('accepts the phase and view literals the terminal renders', () => {
  assert.deepEqual(requestThreadValueProblems(captureSource(), modulesWith()), []);
});

test('reports a capture phase the terminal cannot render', () => {
  const mismatched = captureSource().replace('[data-phase="exited"]', '[data-phase="stopped"]');
  const problems = requestThreadValueProblems(mismatched, modulesWith());
  assert.ok(
    problems.some((problem) => /screenshots\.mjs:\d+: data-phase="stopped"/.test(problem)),
    `expected the stopped phase to be reported: ${problems.join('; ')}`,
  );

  const withoutExited = requestThreadValueProblems(
    captureSource(),
    modulesWith({ terminal: TERMINAL.replace(" | 'exited'", '') }),
  );
  assert.ok(withoutExited.some((problem) => problem.includes('data-phase="exited"')));

  const withoutPhaseType = requestThreadValueProblems(
    captureSource(),
    modulesWith({ terminal: TERMINAL.replace(/type Phase[^\n]*\n/, '') }),
  );
  assert.ok(withoutPhaseType.some((problem) => problem.includes('type Phase')));
});

test('reports a capture view the terminal cannot render', () => {
  const mismatched = captureSource().replace('[data-view="transcript"]', '[data-view="raw"]');
  const problems = requestThreadValueProblems(mismatched, modulesWith());
  assert.ok(
    problems.some((problem) => /screenshots\.mjs:\d+: data-view="raw"/.test(problem)),
    `expected the raw view to be reported: ${problems.join('; ')}`,
  );

  const withoutView = requestThreadValueProblems(
    captureSource(),
    modulesWith({
      terminal: TERMINAL.replace("      data-view={transcriptView ? 'transcript' : 'terminal'}\n", ''),
    }),
  );
  assert.ok(withoutView.some((problem) => problem.includes('data-view={...}')));

  const renamed = requestThreadValueProblems(
    captureSource(),
    modulesWith({
      terminal: TERMINAL.replace("'transcript' : 'terminal'", "'raw' : 'terminal'"),
    }),
  );
  assert.ok(renamed.some((problem) => problem.includes('data-view="transcript"')));
});

test('accepts the exact lane selector and both Board templates', () => {
  assert.deepEqual(boardColumnProblems(board()), []);
});

test('reports a lane selector that can match handles, a prefix, or a sibling family', () => {
  for (const laneSelector of [
    '[data-testid^="column-"]:not([data-testid^="column-handle-"])',
    '[data-testid="column-intake"]',
    '[data-testid="column-handle-intake"], [data-testid="column-review"]',
  ]) {
    const problems = boardColumnProblems(board({ laneSelector }));
    assert.ok(
      problems.some((problem) => problem.includes('board-columns.mjs')),
      `expected ${laneSelector} to be reported: ${problems.join('; ')}`,
    );
  }
});

test('reports lanes that drift from COLUMNS or repeat', () => {
  const drift = boardColumnProblems(board({ laneIds: ['intake', 'merge'] }));
  assert.ok(drift.some((problem) => problem.includes('differ from the app COLUMNS')));

  const repeated = boardColumnProblems(board({ laneIds: ['intake', 'intake'] }));
  assert.ok(repeated.some((problem) => problem.includes('more than once')));
});

test('reports a Board that drops the lane or handle template', () => {
  for (const template of ['column-${column}', 'column-handle-${column}']) {
    const modules = modulesWith().map((module) =>
      module.file === 'Board.tsx'
        ? { ...module, source: module.source.replace(`data-testid={\`${template}\`}`, '') }
        : module,
    );
    const problems = boardColumnProblems(board({ modules }));
    assert.ok(
      problems.some((problem) => problem.includes(template)),
      `expected missing ${template} to be reported: ${problems.join('; ')}`,
    );
  }
});

test('reports a lane id that collides with the column test-id family', () => {
  const lanes = ['column-intake', 'review'];
  const problems = boardColumnProblems(
    board({
      columns: lanes,
      laneIds: lanes,
      laneSelector: lanes.map((lane) => `[data-testid="column-${lane}"]`).join(', '),
    }),
  );
  assert.ok(problems.some((problem) => problem.includes('column-* test-id family')));
});

test('the all-good fixture satisfies the whole contract', () => {
  assert.deepEqual(
    collectScreenshotContractProblems({
      captureSource: captureSource(),
      modules: modulesWith(),
      columns: LANES,
      laneIds: LANES,
      laneSelector: LANE_SELECTOR,
    }),
    [],
  );
});

test('the combined checker surfaces a capture-side drift', () => {
  const problems = collectScreenshotContractProblems({
    captureSource: `${captureSource()}\n${wait('[data-testid^="column-"]')}`,
    modules: modulesWith(),
    columns: LANES,
    laneIds: LANES,
    laneSelector: LANE_SELECTOR,
  });
  assert.ok(problems.some((problem) => problem.includes('data-testid^=')));
});
