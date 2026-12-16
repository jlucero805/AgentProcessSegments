# Agent handoff

Formerly Sandbox Harness.

You are picking up a rebuild of the Agent Process Segments brain. Read this file first,
then `docs/01-system-spec.md`. Code beats docs when they disagree; when code is wrong
against the spec, say so rather than silently following either.

## What this is

A local Node/TS service that drives headless agent sessions through
Intake → Plan → Implement → Review → Finalize. The agent substrate is swappable
(`APS_HARNESS=claude` is the default; `opencode` is supported). One port serves
`/api`, `/ws`, and the built SPA. Requests live in SQLite, one persistent agent session
per request, one git worktree per request, and a knowledge base fed by human-approved
digests.

## Ground truth

1. `src/server/src/**` is the system.
2. `docs/01-system-spec.md` is the governing contract.
3. `docs/02-status.md` is built versus not built, and it goes stale fast. Check it
   against `git log`.
4. `docs/03-decisions.md` explains choices that look arbitrary until you read them.
5. `docs/04-design-liberties.md` lists the autonomous choices made after the handoff,
   with alternatives, for operator review.
6. `docs/06-refactor-audit.md` records the duplication/bug audit, what was fixed, and
   what was deliberately deferred.
7. `docs/07-process-segments.md` is the process.json contract and automation semantics.
8. `docs/08-user-workflows.md` is the operator workflow: cells, process choices, master
   observation, requests, review, and finalize.
9. `docs/09-backlog.md` holds scoped but unbuilt work (external budget delivery, hard-cap
   refinements, and pricing maintenance at scale). Usage rollups, budget alerts, hard
   caps, and estimated pricing are built.
10. `docs/10-error-log.md` is the error-only log contract: path, format, rotation, sites.
11. `docs/11-skills.md` is slash-command/skill discovery and invocation in chats.
12. `docs/12-terminals.md` is the daemon-owned PTY lifecycle, request harness terminal lease, session list, and API.
13. `docs/13-cell-wizard.md` is the cell creation chat and policy setup workflow.
14. `docs/14-webhook-payloads.md` is the receiver-facing webhook payload reference:
    budget alerts and event notifications, their discriminators, fields, and ids.
15. `docs/15-security-model.md` records the delegated-authentication decision (D160), the
    exact Host allowlist, and the same-origin guard. The orchestration layer does not
    authenticate operators; each harness owns its provider credentials.
    `docs/02-status.md` is the built/not-built authority.

## State at handoff

- `main` is deployed to the remote; every unit below was committed as it passed.
- 2211 vitest cases: 1423 server across 72 files (one environmental root-skip) and 788 web across 50 files, all green.
- Seven proof scripts: `scripts/smoke.sh` (built brain over a socket),
  `scripts/mcp-smoke.mjs` (built brain plus built MCP server over real stdio),
  `scripts/claude-mock-smoke.mjs` (real Claude binary against a mock Anthropic API),
  `scripts/e2e.mjs` (built brain + deterministic mock Claude, isolated DB, dedicated E2E
  cell, no KB indexing), `scripts/screenshot-smoke.sh` (real capture on a clean host;
  scheduled/opt-in CI only, never in `npm test`), `scripts/screenshot-byte-stability.mjs`
  (two independent captures into throwaway directories; fails unless their PNG bytes
  match; CI smoke only, never in `npm test`), and `scripts/systemd-sandbox-probe.mjs`
  (manual transient-unit sandbox exercise; never in lint or CI).
- Built: db and migrations, domain, request/cells/KB repositories, HTTP surface with
  NDJSON streams, engine with reattach and resume, stream parsers, worktrees, MCP server,
  plugin manager, models with fallback, the SPA (board, drawer, chat, cells, skills,
  knowledge base), a mobile shell, durable chat with URL route restore, queued messages
  and stop/interject, one thread across workflow segments, a Config page with XDG
  settings and a structured process editor, configurable global and per-cell process
  segments with per-cell tickers, follow-up callouts, event log, per-cell master chats,
  a first-class Cell master detail with prompts/activity/chat, configurable per-cell
  scorecards over a trailing window (persisted reports, read-only summary session,
  polling scheduler with catch-up and backoff, a dedicated page for browsing reports
  per cell with a generation-time period filter — presets plus a custom date-and-time range,
  with the applied period kept in the URL and restored on reload — keyset paging, one
  latest-per-cell all-cells feed or one flat cross-cell feed with
  server-side paging, and the Cell master drawer's latest-five view scoped by the same
  selectable generation-time period, including Custom), a cell creation flow that
  defines the policy up front with an editable setup chat, per-cell concurrency caps,
  model/effort defaults, auto-compaction thresholds, advisory overall/per-cell spend
  budgets with durable alerts, opt-in hard caps that pause new work and stop in-flight
  turns in the paused scope including a strict unknown-cost mode, time-boxed operator
  overrides that release a pause without changing the cap, a read-only override history,
  an in-app alert/pause banner,
  opt-in signed webhook, SMTP email, and native
  Slack/Discord bot delivery with per-scope routing, an optional single-worker Merge step
  with per-segment caps, an in-app Help docs viewer, a desktop-only maximizable PTY
  terminal independent of agent sessions, bounded turn/MCP waits with stderr diagnostics,
  a systemd user unit for a VPS, an opt-in brain heartbeat lock that
  `migrate-paths` reads when the HTTP port is unreachable, a reviewed live-VPS cutover
  script
  (`deploy/cutover-vps.sh`, `npm run cutover:vps`) that detaches, drains, moves, verifies,
  reconciles the terminal daemon unit without restarting an active daemon, prunes older
  `~/.aps-cutover/runs/` evidence, and rolls back, a self-hosted upgrade
  script (`deploy/upgrade-vps.sh`,
  `npm run upgrade:vps`) that detaches, drains, fast-forwards, rebuilds, reconciles the
  terminal daemon unit without restarting an active daemon, restarts, verifies, rolls
  back in place, and prunes older `~/.aps-cutover/upgrades/` evidence
  with `--keep-runs`/`--keep-days`/`--no-prune` or on demand with
  `npm run prune:upgrades`, with owner-only `0700` run directories
  for both scripts and a `0600` upgrade snapshot, a harness seam with `claude` and
  `opencode` adapters,
  OpenCode plugin parity (skills and slash commands), chat slash-menu skill discovery
  with per-request
  target-repo skills, per-turn token/cost usage tracking with a Usage dashboard with
  per-cell/per-segment cost and wall-clock/active cycle time, and
  request-level card, configurable master-activity retention for `master_events`,
  configurable scorecard-history retention for `cell_summaries`, configurable
  budget-alert and delivery-outbox retention, configurable spend-cap override retention,
  cell-delete cleanup for
  activity and reserved master/summary session directories,
  configurable retention for terminal request workdirs and leftover worktrees,
  effective-dated operator-maintained model pricing with reported-versus-estimated cost
  accounting, a GitHub Actions CI workflow published at `.github/workflows/ci.yml`
  from the `deploy/ci-workflow.yml` template, and a scheduled/opt-in clean-host
  screenshot workflow source at `deploy/screenshot-smoke-workflow.yml` (publish it to
  `.github/workflows/screenshot-smoke.yml` with a `workflow`-scoped credential). User MCP
  servers are merged into request sessions for both.
  OpenCode and Claude are both verified end to end (turn, MCP tools, resume across a
  brain restart); Claude runs against a local mock API, OpenCode against its live CLI.
- Not built: KB embeddings, fan-out to multiple chat
  destinations per scope, webhook/email per-scope routing, interactive acknowledgement,
  and pricing maintenance at scale such as bulk import, tiers, or non-USD currencies
  (scoped in `docs/09-backlog.md`). Usage retention with daily rollups is built.
  Review automation is configurable per cell, but Finalize is manual-only: the master
  never schedules it and the human indexes into the KB.

## Commands

```bash
npm ci --include=dev           # keeps devDependencies under an inherited NODE_ENV=production;
                               # use npm install --include=dev when the lockfile changes
# Workspace test/typecheck/build/dev/preview, root dev, and lint:js/lint:md preflight
# the project-local tsc/vitest/eslint/markdownlint-cli2/vite/concurrently/tsx binaries;
# root typecheck/test/build/e2e inherit that check through their workspace scripts.
# A missing install prints the `npm ci --include=dev` hint instead of a raw "not found".
npm run typecheck              # server src + tests + vitest config, then web app + config; must print nothing
npm run lint                   # eslint + web static guards + shell + actionlint + systemd unit (sandbox) + markdownlint, zero warnings
npm run probe:sandbox           # manual: boot the brain under one candidate systemd
                               # directive and exercise PTY/turns/worktrees; needs a
                               # user manager and agent CLI, never part of lint or CI
npm test                       # 1423 server + 788 web, the umask 077 re-run, and the e2e env guard
                               # both suites cap vitest at 4 workers by default; set
                               # APS_TEST_MAX_WORKERS=<n> to change it, or 0/off to uncap
npm run check:test-counts      # verify the quoted Vitest totals against a real run (CI step);
                               # pass -- --docs-only to check the docs without running
                               # suites, or -- --update to apply disk file counts, run
                               # the suites, and rewrite the five numbers and comment
npm run check:web-timer-waits  # static guard: Testing Library waitFor/findBy* after
                               # vi.useFakeTimers in a web test; allowlist with a comment
npm run check:web-terminal-add # static guard: TerminalPanel toolbar + clicks before
                               # the button is enabled; allowlist with a comment
npm run check:web-wait-budgets # static guard: a web wait budget at or above its
                               # enclosing case/hook timeout times out first
npm run check:docs             # local Markdown links, images, Help anchors, manifest pages,
                               # served screenshots, SPA Help targets, decision-entry structure
npm run check:docs:external    # manual/periodic: fetch external Markdown links; never a gate
npm run test:e2e-env           # node:test guards auto-discovered from scripts/**/*.test.mjs:
                               # proof-script spawn env, webhook receiver example,
                               # missing-Puppeteer policy, exact board-lane selector
                               # for the screenshot and ui-smoke waits, screenshot
                               # and ui-smoke selector contract (exact matchers,
                               # single-owner hooks, pinned thread phase/view),
                               # screenshot paint freeze and bundled-font wait, stale
                               # screenshot artifacts, pinned visible fixture root,
                               # temp-dir reaper argument/name matchers,
                               # capture lock policy and its stale recovery,
                               # screenshot environment/hash-report and --check-unchanged guards,
                               # verified Chrome archive install helper,
                               # two-run screenshot byte-stability guard,
                               # interrupt cleanup, clean-host screenshot-smoke wiring,
                               # native-module preflight, repair umask runner, GitHub scope
                               # preflight/grant, external-link classifier, web
                               # fake-timer wait scanner, terminal toolbar +
                               # create-click scanner
npm run check:native           # native modules load; Linux toolchain + npm/python floor
npm run check:github-scope     # token scopes for pushes under .github/workflows/ (0 = safe)
npm run grant:github-scope     # interactive or --device-code-file: add the workflow scope
npm run e2e                    # build + isolated API workflow (mock agent, dedicated E2E cell)
npm run test:web-stress        # manual: web suite 3x under 4 CPU hogs; fails on a failed
                               # iteration, a dead hog, or a missing result report
npm run test:server-stress     # same contract for the server suite (`--suite server`)
npm run build                  # vite into src/web/dist, then tsc into src/server/dist;
                               # each writes a content-hash .build.json manifest
npm run dev                    # brain plus the Vite dev server (proxies /api and /ws)
APS_HARNESS=opencode APS_DB=/tmp/agent-process-segments.sqlite node src/server/dist/app.js
./scripts/smoke.sh             # health, create, list, 400, 404 over a real socket
node scripts/mcp-smoke.mjs     # tools over stdio, persisted into SQLite
node scripts/claude-mock-smoke.mjs  # real claude binary + mock Anthropic API
node scripts/ui-smoke.mjs      # optional real-browser check; fails without Puppeteer
                               # (--allow-missing-puppeteer skips deliberately)
UI_MOBILE=1 node scripts/ui-smoke.mjs  # same smoke at 390x844
node scripts/screenshots.mjs   # refresh README/Help screenshots; needs a fresh
                               # `npm run build` (fails on a missing, corrupt, or
                               # mismatched manifest) and optional Puppeteer
                               # (--allow-missing-puppeteer skips deliberately)
                               # starts its own brain and terminal daemon;
                               # stages every capture, validates, then replaces;
                               # holds /tmp/aps-screenshots-demo.lock, so a second
                               # run exits non-zero naming the holder
                               # refuses when /tmp has under 256 MiB free
                               # SIGINT/SIGTERM close the browser, brain, daemon,
                               # temp dir, and release the lock
node scripts/screenshots.mjs --check-unchanged  # verify committed bytes without
                               # writing; exits non-zero on any difference
node scripts/screenshot-byte-stability.mjs  # capture twice into throwaway dirs with
                               # different TMPDIR values; fails unless the PNG bytes match
./scripts/screenshot-smoke.sh  # clean-host proof after build + Puppeteer/Chrome;
                               # fails on an active terminal unit and requires the
                               # persistent-daemon proof plus a fresh terminal.png
node scripts/clean-test-tmp.mjs  # dry-run: stale test temp dirs; --apply to delete
npm run migrate:paths           # move legacy paths; refuses while a brain unit, process,
                                # answering health endpoint, or fresh brain lock is present
npm run migrate:branches        # dry-run/manual recovery for legacy sbox/* refs;
                                # terminal transitions retire them automatically.
                                # --prune-orphans also retires refs with no request row
npm run repair:permissions      # tighten old request workdirs (dry run first);
                                # refuses a symlinked requests/ root
npm run repair:upgrades         # tighten old upgrade run dirs/snapshots (dry run first)
npm run repair:runs             # tighten the cutover root and old run dirs (dry run first)
npm run prune:cutover -- --dry-run  # prune old cutover runs by hand; keeps
                                    # latest, newest success, newest 10, 30 days
npm run prune:upgrades -- --dry-run # prune old upgrade runs by hand; keeps
                                    # latest, newest success, newest 10, 30 days
npm run cutover:vps -- --help   # live self-hosted migration; run --dry-run first
                                # also installs the terminal daemon unit;
                                # prunes older runs by default; --no-prune opts out
npm run upgrade:vps -- --dry-run  # pull + rebuild + restart; --detach inside the brain
                                  # also installs the terminal daemon unit;
                                  # prunes older upgrade runs; --no-prune opts out
# on a VPS, the brain runs as a systemd user unit:
systemctl --user restart agent-process-segments
journalctl --user -u agent-process-segments -n 50 --no-pager
```

## Environment facts that will bite

- **The web Vitest config pins `NODE_ENV=test`.** The brain unit exports
  `NODE_ENV=production` and agent shells inherit it, so a bare `vitest` run would load
  React's production build and fail every render with `act(...) is not supported in
  production builds of React`. `src/web/vite.config.ts` sets `test.env.NODE_ENV`, and
  `src/web/src/viteConfig.test.ts` guards it; keep both. The regression check is
  `NODE_ENV=production npm test --workspace src/web`, which the published CI workflow
  (`.github/workflows/ci.yml`) runs as its own step. The manual stress runners
  (`npm run test:web-stress`, `npm run test:server-stress`) pin `NODE_ENV=test` through
  `buildPinnedEnv` for the same reason, independent of the config pin.
- **The web suite runs in `pool: 'vmThreads'`.** It creates one jsdom environment per
  worker instead of one per test file, which roughly halves wall time while keeping
  per-file isolation. `test.maxWorkers` defaults to
  `min(4, availableParallelism())` through `scripts/vitest-workers.mjs`;
  `APS_TEST_MAX_WORKERS=<positive integer>` sets an exact count and `0`/`off` restores
  Vitest's default. A VM context has no `ReadableStream`/`TransformStream`, so
  `src/web/src/test/setup.ts` seeds them from `node:stream/web`; `viteConfig.test.ts`
  guards the pool, the `NODE_ENV=test` pin, and the worker cap. Do not switch to
  `isolate: false`: it shares one environment across files and breaks the HelpPanel
  Mermaid and ClarifyChat queue suites.
- **Fake timers defeat Testing Library's `waitFor`.** `@testing-library/dom` only
  recognizes Jest fake timers, so under Vitest a case that fakes `setInterval` (the
  terminal reconciliation poll) or `setTimeout` (the reconnect backoff) never retries,
  and `findBy*` fails the same way. Wait through `src/web/src/test/waitFor.ts`
  (`waitForUi`, backed by `vi.waitFor`) instead: its retry and timeout use the real
  timers captured before `vi.useFakeTimers()`, and it advances the fake clock by
  `interval` per retry, so assert exact timer or poll counts only after an explicit
  `advance(...)`. `npm run check:web-timer-waits` (run by `npm run lint`, so CI covers
  it) fails a web test that waits through Testing Library while fake timers are
  installed. For a deliberate
  exception, put `// aps-allow-real-timer-wait: <reason>` on the wait's line or the
  comment-only line immediately above it.
- **A wait budget must stay below its case/hook budget.** Vitest 5 defaults to
  5 s per case and 10 s per hook, and `src/web/vite.config.ts` leaves both unset
  (D150). A `waitFor`/`findBy*`/`waitForUi`/`vi.waitFor` budget at or above the
  enclosing timeout makes the case die with `Test timed out` before the wait
  reports its assertion. Keep the wait strictly below; long flows use the
  30 s/60 s per-case convention. `npm run check:web-wait-budgets` (run by
  `npm run lint`, so CI covers it) scans `src/web/src/**/*.test.{ts,tsx}`. It
  does not follow helper calls (a wait in a module/describe-level helper is
  outside any case), imported/reexported/computed budgets, or aliased
  `it`/`test`/`vi`, so keep a helper caller's case budget above the helper's
  internal waits.
- **The terminal toolbar `+` is disabled until the initial ensure settles.**
  `src/web/src/TerminalPanel.tsx` renders it with `disabled={loading || creating}`,
  and `newTerminal()` returns early while `loading` is true, so a test that clicks
  a freshly queried button can drop the click under CPU load.
  `src/web/src/TerminalPanel.test.tsx` provides `newTerminalButton()`, which waits
  for `toBeEnabled()`; click through it, or wait for `Loading terminals…` to clear
  in the same case. `npm run check:web-terminal-add` (run by `npm run lint`, so CI
  covers it) rejects any other toolbar-`+` click. For a deliberate exception, put
  `// aps-allow-new-terminal-race: <reason>` on the click's line or the
  comment-only line immediately above it.
- **The server suite caps Vitest at 4 workers by default.** Vitest's own default is
  `availableParallelism() - 1`, which oversubscribes a high-core, memory-constrained host
  and turns the suite into spawn/git/exec failures instead of assertion failures.
  `src/server/vitest.config.mts` resolves `maxWorkers` through `src/server/vitest-workers.ts`
  as `min(4, availableParallelism())`; the guard is `src/server/test/vitest-workers.test.ts`.
  `APS_TEST_MAX_WORKERS=<positive integer>` sets an exact count (it may exceed the core
  count), while `APS_TEST_MAX_WORKERS=0` or `off` leaves `maxWorkers` unset. Any other value
  fails config load. The manual stress runners forward `APS_TEST_MAX_WORKERS` from the
  operator's shell through their pinned child env (validated before the suite starts),
  so the override reaches both `npm run test:server-stress` and
  `npm run test:web-stress`; they still scrub every other inherited `APS_*` name. Unset
  or empty keeps the capped default inside the stress run.
- **Script, HTTP, and process-spawning server tests carry an explicit timeout.** The
  four integration files (`src/server/test/cutover.test.ts`, `upgrade.test.ts`,
  `http.test.ts`, `dev-preflight.test.ts`) and any test elsewhere that calls `makeApp`,
  `runProcess`, a `node:child_process` spawn API, a `node-pty` spawn, or a local wrapper
  that reaches one — including imported/re-exported functions, class constructors or
  methods on constructed instances, and helper aliases — must pass a third `it`/`test`
  argument, for example `30_000` or a local `TEST_TIMEOUT`. The rest of the suite keeps
  Vitest's 5 s default; do not add a global `testTimeout`.
  `src/server/test/test-timeout-guard.test.ts` enforces this and names the file and
  test. It resolves same-file test-registration aliases such as
  `const posixIt = it.skipIf(...)` and follows local `src/server` imports/re-exports and
  class wrappers transitively. It also treats a direct local
  `util.promisify(<spawn API>)` binding as spawning. Arbitrary higher-order passing
  (such as callbacks, or promisifying through a computed/aliased expression),
  reflection/dynamic dispatch, computed method names, object-literal methods,
  third-party module internals, imported/modifier test aliases, and assignments after
  declaration remain out of reach.
- **A host may run `umask 0077`.** Test fixtures must not rely on `mkdirSync` defaults:
  force every directory and file mode with an explicit `chmod` so the suite passes under
  both `022` and `077`. `src/server/test/repair-fixtures.ts` owns the shared repair
  fixtures and `repair-fixtures.test.ts` covers the umask and existing-parent rules.
  `src/server/test/tmp.ts` owns `modeOf(target)`, the one place the test suite masks
  permission bits; import it (from `./tmp.js`, or the `repair-fixtures.ts` re-export in
  the repair suites) and assert `modeOf(path)` instead of inlining
  `statSync(path).mode & 0o777`. A second inline mask or local copy re-duplicates the
  helper, so do not add one; `src/server/test/tmp.test.ts` enforces this.
  `src/server/test/process-gone.ts` owns `expectProcessGone(pid)`, the one place the
  suite polls PID liveness after a kill; it waits up to `PROCESS_GONE_TIMEOUT_MS` (20s)
  for the asynchronous reap, above Vitest's 1s `vi.waitFor` default. It requires a
  positive integer PID and treats only `ESRCH` as proof the process is gone, so `EPERM`
  or a special target such as `0` can never satisfy it. Import it instead of inlining
  `vi.waitFor(() => process.kill(pid, 0))` or a local copy, and derive per-test timeouts
  from the constant so they stay above the budget;
  `src/server/test/process-gone.test.ts` enforces the single-owner rule.
  `npm test` runs the whole server suite at the inherited umask and again under `077`
  (root `test:server-umask`, guarded by `scripts/test-umask-gate.test.mjs`; the CI
  `npm test` step is guarded by `src/server/test/ci-workflow.test.ts`). The narrower
  `npm run test:umask` remains available for targeted local runs through
  `scripts/test-repair-umask.mjs` (guarded by `scripts/test-repair-umask.test.mjs`);
  it is not part of `npm test`. From `src/server`, run the suites under both umasks
  when touching fixture creation.
- **Every JavaScript proof script's child env is hermetic.** `scripts/e2e/env.mjs` is the shared
  builder: `scrubEnv` drops every inherited `APS_*`, `SBOX_*`, `ANTHROPIC_*`, `CLAUDE_*`,
  and `OPENAI_*` variable, then `buildPinnedEnv` applies validated pins so a pin always
  wins. `scripts/e2e.mjs`, `scripts/claude-mock-smoke.mjs`, `scripts/mcp-smoke.mjs`, and
  `scripts/screenshots.mjs` all spawn through it; none spreads `process.env`. Without
  that, a host `APS_TURN_TIMEOUT_MS`, `APS_PLUGINS_DIR`, or legacy `SBOX_HARNESS_BIN`
  silently changes what a proof proves. The screenshot tool also pins its capture
  browser (`SCREENSHOT_BROWSER_PINS`, `CAPTURE_BROWSER_ARGS`, `--lang=en-US`): the master
  drawer formats clock text in the browser, so an inherited `LANG`/`TZ` would otherwise
  change the committed image. UI text no longer depends on the host: the SPA ships Inter
  (roman and italic), JetBrains Mono (regular and bold), and the Noto Sans Symbols 2 and
  Noto Sans Math exact subsets from `src/web/public/fonts/` (SIL OFL 1.1, their
  licenses beside the faces), `@font-face` in `src/web/src/styles.css` declares them with
  `font-display: block`, the symbol faces carry Basic-Latin-free `unicode-range` values,
  `index.html` preloads the Inter roman and JetBrains Mono regular faces, and
  `captureStableShot` explicitly loads and waits for every declared face of every bundled
  family through `scripts/e2e/screenshot-fonts.mjs` before every shot. `@font-face` never
  takes a `local()` source or a third-party URL: a host-installed face or a CDN would put
  the committed bytes back under someone else's control. The shared mono stack in
  `src/web/src/fonts.ts` is first in Tailwind and both xterm surfaces, disables coding
  ligatures, and triggers a remeasure/re-fit after the two weights load. The terminal
  publishes its fitted `cols`/`rows`; the capture refuses a fit narrower than the staged
  120-column PTY. `src/web/public` is a web build input
  (`scripts/e2e/build-freshness.mjs`), so replacing a font makes the built SPA stale.
  Before the first shot it visits every captured route and probes every visible text
  owner for the platform fonts Chromium used, then prints the exact Chrome build,
  OS/arch, viewport scale, locale/timezone, the exact font family union, launch flags, and
  recorded host details, and reports each staged capture as unchanged, changed, or new
  against the committed file. `--check-unchanged` writes nothing and exits non-zero on
  any difference, so a cross-host Chrome or font change is evidence to explain rather
  than silent churn. The capture browser, archive, and fonts are pinned by
  `scripts/e2e/capture-environment.json`; a mismatch refuses the run before the first
  shot and names each expected/actual value, the pinned install command, the verified
  archive install helper, the archive URL and checksum, and the required font packages,
  while `--accept-environment-change` republishes every image and then rewrites the
  record. The verified helper reads `scripts/e2e/capture-environment.json` and passes the
  recorded archive SHA-256 to `@puppeteer/browsers`; a mismatch fails with the expected
  and actual hashes, while a warm cache is reported as a reuse rather than a fresh proof.
  Its opt-in `--verify` mode downloads the archive into a fresh throwaway Puppeteer cache
  with `unpack: false`, re-hashes it, removes it, and leaves the real cache untouched; it
  needs the network, so it stays out of `npm test`, lint, and the clean-host workflow. The
  reuse message and capture refusal hints name that command when the record carries an
  archive hash.
  The suggested accept command is runnable as printed: a changed Chrome build, platform,
  or architecture also lists `--chrome-archive-revision` and `--chrome-archive-sha256`,
  and a same-build change keeps the plain command.
  It
  starts its own terminal daemon from the built `daemon-main.js` with the same pins, so
  the terminal capture stays on the daemon backend and never attaches to the host's
  socket. Before staging the demo board it asserts the pins still require that daemon and
  keep the socket inside the throwaway data dir; a host service or inherited setting
  cannot satisfy the capture. It also runs the seed, the spawned server (through the
  `scripts/e2e/pinned-clock-preload.mjs` `--import` hook), and the capture browser at
  one fixture instant from `scripts/e2e/pinned-clock.mjs`, and derives fixture ids from
  stable labels through `scripts/e2e/fixture-id.mjs`, so a real date change or a fresh
  UUID cannot alter the images. The Claude and MCP smokes keep deliberate
  `SBOX_*` pins to prove the legacy aliases: scrubbing inherited `APS_*` first is what
  makes those pins authoritative. The Claude smoke pins its legacy
  `SBOX_CONFIG`/`SBOX_PROCESS`/`SBOX_ERROR_LOG` paths; the MCP smoke pins the canonical
  `APS_*` paths. Both pin `XDG_CONFIG_HOME`/`XDG_STATE_HOME`, and the MCP smoke also pins
  `OPENCODE_CONFIG_DIR`, because `loadConfig()` and `SkillCatalog` read those directories
  directly, outside `readEnv`. The proof builders reject missing or relative paths so a
  dropped mock or port cannot fall back to a real CLI on `PATH`; they carry no operator
  credential because the brain has no auth guard (D160). `scripts/e2e/env.test.mjs`
  guards the builders and each script's call site (`npm run test:e2e-env`). Generated
  `mcp-config.json` and `opencode.json` are `0600`.
  CI's E2E, MCP stdio, and Claude mock smoke steps export the same hostile sentinels
  (`SBOX_HARNESS_BIN=/bin/false`, `APS_HARNESS=opencode`,
  `APS_BRAIN_URL=http://127.0.0.1:1`, `APS_REQUEST_ID=hostile-request`, ...);
  reproduce it with `npm run build`, then `env SBOX_HARNESS_BIN=/bin/false
  APS_HARNESS=opencode node scripts/e2e.mjs`, and the same env with
  `node scripts/mcp-smoke.mjs` or `node scripts/claude-mock-smoke.mjs`.
  `src/server/test/ci-workflow.test.ts` covers every proof step, keeps the E2E
  and MCP blocks identical, and fails if the published workflow drifts from the template.
- **No live Anthropic account here.** `opencode` is authenticated, and a cached Claude
  Code binary can be supplied to the brain with `APS_CLAUDE_BIN`.
  `scripts/claude-mock-smoke.mjs` verifies the Claude harness against a local mock
  Anthropic API (stream, MCP tool, `--resume`, model probe) and skips when no binary is
  found. Its own binary discovery is script-scoped: `--claude-bin <path>` or
  `CLAUDE_MOCK_SMOKE_BIN`, then `claude` on `PATH`. Inherited `APS_CLAUDE_BIN` and the
  legacy `SBOX_CLAUDE_BIN` are ignored so production config cannot choose the binary
  under test. The chosen file must answer `--version` with "Claude Code" within 5 s: a
  wrong explicit choice fails the run, while a wrong `claude` on `PATH` is skipped.
  Do not infer live Claude model behavior from the mock.
- **OpenCode is one-shot per message.** The adapter starts
  `opencode run --format json --auto --standalone` per turn, carries the `ses_…` session
  id, and maps `text`, `tool_use`, `step_finish`, and `error` events. MCP tools surface
  as `execute` code calling `tools.<server>.<tool>()`. Do not add a persistent-child
  assumption to this harness.
- **OpenCode user config is JSONC.** The global `opencode.json` and `opencode.jsonc` are
  both read with `parseJsonc` (comments, trailing commas, and a leading BOM); the
  generated config stays strict JSON. Only those relaxations are accepted, not JSON5
  syntax; project/ancestor files are ignored (see the next bullet).
- **The generated OpenCode config is harness-owned.** `OPENCODE_CONFIG` and
  `OPENCODE_CONFIG_CONTENT` are stripped from the child environment and the
  `opencode models` probe. OpenCode layers both above the generated config, so either
  could replace the reserved `aps` server or a read-only deny rule. A set variable warns
  once by name; never log its value.
- **Project OpenCode config is ignored.** Every OpenCode child and the `opencode models`
  probe set `OPENCODE_CONFIG_PROJECT_DISABLE=1`; project and ancestor
  `opencode.json(c)`/`.opencode` config cannot add MCP servers, plugins, skills, agents,
  or permissions. A file found at the session cwd or an ancestor is named once on
  stderr by path only, never by its contents, so a repo can tell its config is ignored.
  User settings come from the global config directory the harness merges. Never describe
  `OPENCODE_CONFIG_DIR` as outranking project config.
- **Claude allow rules support MCP wildcards.** User servers merged from
  `~/.claude.json` and `<cwd>/.mcp.json` are allowed with `mcp__<server>__*`, alongside
  the explicit harness tools. Merge order follows Claude's local > project > user
  precedence; a same-named server keeps the highest-precedence entry whole, and the
  reserved-`aps` warning names the winning file and scope.
- **Pin a child's `PWD` to its cwd.** OpenCode resolves its project root from `PWD`; an
  inherited value points it at the brain's directory and breaks per-request config and
  commands. Both harness adapters set it on spawn.
- **App settings are not env config.** Scheduler policy lives in
  `$XDG_CONFIG_HOME/agent-process-segments/config.json` (`APS_CONFIG`), and process segments
  live in `process.json` (`APS_PROCESS`). Both are zod-validated and written atomically.
  Each settings block and notification channel validates on its own: one invalid unit
  falls back to that unit's defaults, is reported as `settings.invalid` with its `block`
  name, and leaves every other block intact; only an unreadable or non-JSON file falls
  back to all defaults. Loading never writes. Before the first save after an unusable
  load, the raw file is copied to a sibling `config.json.invalid-<UTC>` (owner-only,
  never overwriting an earlier copy); a failed copy refuses the save and reports
  `settings.backupFailed`. The same load reports are returned as `warnings` by
  `GET/PATCH /api/config`; the Config page names each reset block in a banner until the
  next successful save and shows the path of the preserved copy (`preservedPath`) after
  the save that makes it, plus every existing copy (`preservedCopies`, newest first).
  `process.json` follows the same preserve-before-overwrite rule,
  keeps at most the five newest `process.json.invalid-*` copies (pruning older ones after
  a successful save; a prune failure reports `process.pruneFailed` without refusing the
  save), and reports `process.backupFailed` for a failed copy. `process.json` is re-read on
  every `get()`, so a valid on-disk edit takes effect without a restart; an unusable file
  still reports once per distinct state. `GET/PATCH /api/process`
  return this process's copy as `preservedPath` and every existing
  `process.json.invalid-*` copy as `preservedCopies` (newest first), and the global
  process editor lists them, including copies left by earlier runs; `preservedPath`
  itself is still in memory. Env still owns paths, ports, and the harness.
- **APS is canonical, SBOX is legacy.** Read every runtime variable through
  `readEnv()` in `src/server/src/env.ts`: `APS_*` wins when defined (including an empty
  string), then the old `SBOX_*` alias. Resolve default paths through `loadConfig`; it
  prefers an existing `agent-process-segments` location and falls back to an existing
  `sandbox-harness` one. Do not add a fresh `process.env.SBOX_*` read or a new hardcoded
  default outside `config.ts`. Startup warns once, with names only and never values, when
  any `SBOX_*` name is still set; `legacyEnvNames` and `legacyEnvWarning` in `env.ts` build
  that line. Operators move data with `npm run migrate:paths` and rename variables to
  `APS_*` to clear the warning.
  Path-valued settings (`DATA_DIR`, `CONFIG`, `PROCESS`, `ERROR_LOG`, `DB`, `WEB_DIR`,
  `DOCS_DIR`, `PLUGINS_DIR`, `TERMINAL_CWD`, and the harness binaries) are read through
  `readNonEmptyEnv()`: a blank or whitespace-only value is ignored, the lookup continues
  with a non-blank `SBOX_*` alias and then the default/legacy location, and startup warns
  once with the blank names only. Non-blank paths are used verbatim; `APS_DB=':memory:'`
  stays valid. `XDG_CONFIG_HOME` and `XDG_STATE_HOME` have no APS/SBOX alias; they are
  read through `readNonBlankEnv()`, and a blank or whitespace-only base falls back to
  `~/.config` / `~/.local/state` before the same default/legacy choice. The startup
  warning names those exact variables too. Do not apply this to settings where `''` is
  meaningful (`APS_DEFAULT_MODEL`), which keep using `readEnv()`.
- **Errors are the only persisted logs.** `$XDG_STATE_HOME/agent-process-segments/errors.log`
  (`APS_ERROR_LOG`, `APS_ERROR_LOG_MAX_BYTES`) is NDJSON, size-rotated to `.1`, and
  written only by explicit error paths. Never add routine logging to it.
- **Every request is Host-checked first.** The raw `Host` must match
  `config.allowedHosts` before the Origin check and before routing; `/health`, the SPA,
  and `/assets/*` are not exempt. Defaults are `localhost`, `127.0.0.1`, canonical
  `::1`, the concrete `APS_HOST` (never the wildcard bind `0.0.0.0`/`::`), and
  `APS_ALLOWED_ORIGINS` hostnames; `APS_ALLOWED_HOSTS` adds exact `host`/`host:port`
  entries and a malformed entry fails startup. A miss is `403 forbidden_host`. Never
  trust `X-Forwarded-Host`/`Forwarded` for identity, and never add a wildcard, suffix, or
  DNS rule.
- **The browser terminal is a real PTY.** `APS_TERMINAL=0` disables creation;
  `APS_TERMINAL_CWD` sets its starting directory. Sessions are owned by the detached
  `agent-process-segments-terminal.service` and listed in the UI; hiding the panel only
  detaches, closing a session tab kills it, and a brain restart leaves the shell alive.
  `APS_TERMINAL_DAEMON=0` is the explicit in-process escape hatch; a missing daemon is
  `available:false`, never a silent fallback. It is desktop-only in the UI, but the
  session API is live. Never expose the brain beyond loopback without auth/proxy
  controls, because the terminal is a direct shell.
- **Request chats are leased harness terminals.** The request drawer mounts a PTY running
  the selected harness TUI; the browser never supplies its command, args, env, or cwd.
  `Engine.prepareInteractive` derives them from the request worktree and generated MCP
  config. `HarnessTerminalService` owns the single-driver lease. The pane header shows the
  request branch (when one exists), not the absolute worktree path. Only real input
  (keystroke/paste) refreshes it; attach/focus/resize/replay do not. Opening or
  re-ensuring never invents input, so an unused pane is immediately eligible for a
  takeover (`APS_TERMINAL_IDLE_MS`, default 60 s after the last real input). A master turn defers while fresh
  input is inside that window and preempts an idle TUI; a human lane move always preempts,
  losing half-typed input. Never run the TUI and a headless turn against one harness
  session at once; a failed stop is `409 handoff_failed` and starts no turn.
  While the master holds the lease the pane is a live read-only structured view with
  **Take over**: it cancels the turn, sets a 30-minute human hold, and re-ensures the TUI;
  **Hand to master** clears it. Lane moves clear the hold. Keep the hold in-process and
  expiring, not a persisted credential. Request
  terminals are tagged `kind: harness` with a request key and config fingerprint, live in
  their own cap of four, and stay out of the desktop shell list, badge, and cap. Human TUI
  turns are not mirrored into the APS transcript/agent log and do not set `agentStatus`;
  their completed usage is captured separately as `source = 'human_tui'` from the
  harness-owned log/store, never by parsing PTY output. Do not derive markers or status
  from those logs.

- **Board drag is a lane override; docked panes are resizable.** Dragging a card calls
  `POST /api/requests/:id/move`, which sets the state outside the marker transition graph
  (refusing a working request) and starts no turn. Requests vs Plan sets `clarifyStarted`.
  A drop counts only when this board saw the matching `dragstart`: the React drag ref, not
  the `dataTransfer` payload, authorizes a card move, so external `text/plain` or file
  drags are ignored and keep the browser's default handling. Lane drags are additionally
  checked with `isColumn` against `COLUMNS`; an unknown or spoofed
  `application/x-aps-column` payload is ignored and never reaches `columnOrder` or
  localStorage. Keep the master/segment marker flow as the automation authority. The
  left menu, request drawer, cell-master drawer, and bottom terminal resize through
  `usePanelSize`/`PanelResizeHandle`: clamped,
  keyboard-adjustable, double-click reset, persisted per pane, mobile and maximized
  behavior unchanged.
- **Puppeteer is not a project dependency.** `scripts/ui-smoke.mjs` and
  `scripts/screenshots.mjs` both fail without it unless `--allow-missing-puppeteer`
  is passed.
  A headless Chromium on this host needs the usual shared libraries (`libnss3`,
  `libnspr4`, `libatk*`, `libgbm1`, `libasound2`, …). The scheduled/opt-in
  `screenshot-smoke` workflow source installs the capture's pinned Chrome for Testing
  build, removes any DejaVu package the runner supplies and fails if a DejaVu family
  survives, then runs `scripts/screenshot-byte-stability.mjs` (two independent captures
  into throwaway directories, each under a different `TMPDIR`), a
  `scripts/screenshots.mjs --check-unchanged` pass, and finally
  `scripts/screenshot-smoke.sh` after it is published; the smoke refuses an active
  `agent-process-segments-terminal.service`, a host with a DejaVu family, and requires the
  capture's persistent-daemon proof plus a fresh `terminal.png`.
  `scripts/screenshot-smoke.test.mjs` guards that wiring, and checks the installed build
  and bundled fonts against `scripts/e2e/capture-environment.json`, without a browser.
  The visible Skills and Terminal fixture root is pinned to `/tmp/aps-screenshots-demo` in
  `scripts/e2e/screenshot-fixtures.mjs`; an inherited `TMPDIR` chooses only the hidden
  database/data/config tree and cannot change committed image bytes. That root lives on
  `/tmp`, so the capture host needs 256 MiB (268435456 bytes) free there even when `TMPDIR`
  points at another disk. Before it sweeps stale staging dirs, creates the hidden temp tree,
  takes the sibling lock, or removes the root, it checks the root's filesystem with `statfs`
  and refuses read-only when less than 256 MiB is available, printing the pinned root, the
  probed filesystem, and both amounts; an unreadable probe refuses rather than skipping the
  check, and moving the root is a recapture under `--accept-environment-change`. The capture
  holds the sibling lock `/tmp/aps-screenshots-demo.lock` while it runs, so a second capture
  on the host exits non-zero naming the holder instead of deleting the live run's fixtures;
  a lock left by a killed run is recovered once it is older than
  `LOCK_MAX_AGE_MS` (15 minutes), with a visible `recovering stale lock` line. The capture
  also removes that root best-effort on every exit, including the forced second signal, and
  the removal before staging repairs a hard kill; `scripts/clean-test-tmp.mjs` reaps a
  leftover root by exact name when the OS temp dir is its parent.
  The interactive capture pins the same exact build and font set in that record
  (`chrome@159.0.8154.59` with the bundled `Inter`, `JetBrains Mono`, `Noto Sans
  Symbols 2`, and `Noto Sans Math` families the SPA serves, and an empty host font
  package list), resolves it from the Puppeteer cache or
  `APS_SCREENSHOT_CHROME_PATH`,
  and refuses to capture or publish when the Chrome build, OS family/arch, viewport,
  locale/timezone, exact font family union, or flags differ from the record;
  `--accept-environment-change` is the deliberate opt-in that republishes every image and
  then rewrites the record. Keep the record free of host names, paths, and
  identifiers, and never add the browser or fonts to `package.json`.
- **The UI proofs assert structure, not copy.** `scripts/ui-smoke.mjs` locates
  elements through `data-testid` hooks, accessible `aria-label`s, and Help `data-slug`s;
  `scripts/ui-smoke.test.mjs` fails when one it uses is missing from `src/web/src` or
  the Help manifest, and it runs the smoke's selectors through the same
  `captureLocatorProblems`/`hookOwnershipProblems` contract as the capture, so a
  `data-testid` family matcher or a second hook owner fails without Puppeteer. Its board
  wait uses the same exact lane list (`scripts/e2e/board-columns.mjs`), so drag handles
  or a future `column-*` hook cannot inflate the count. The request drawer
  step requires the harness to have resolved (`harness-effective[data-resolved="true"]`)
  and the Model select to have at least one option (`model-select[data-model-count]`
  other than `0`), not merely the Harness field to be mounted.
  The smoke also removes its request and cell on success, failure, and interrupt.
  `scripts/screenshots.mjs` follows the same rule: it locates the staged board through
  `data-testid` hooks and Help `data-slug`s, and only matches seeded fixture values and
  the brand identity as text. The screenshot board wait also enumerates the six lane ids
  exactly (`scripts/e2e/board-columns.mjs`) so drag handles or a future `column-*` hook
  cannot inflate the count; `scripts/screenshots.test.mjs` compares that list with the app's
  `COLUMNS`. `scripts/e2e/screenshot-contract.mjs` checks the mounted-UI contract
  behind every capture selector: each `data-testid` matcher is exact, each hook is owned
  by one production module (`chat-panel` stays scoped to the cell dialog), and the
  request thread is `RequestHarnessTerminal` with a transcript-gated toggle. The
  capture's `data-phase="exited"` and `data-view="transcript"` waits are pinned to the
  terminal's `Phase` union and view literals, and `ClarifyChat` may render only as its
  fallback. It captures
  every page into `docs/screenshots/.staging-*`,
  validates the staged PNG dimensions, and only then replaces the committed images with
  a synchronous rename/rollback transaction. Before every shot it loads and waits for
  every declared bundled face
  (`scripts/e2e/screenshot-fonts.mjs`), then blurs the active
  element, clears the selection, and disables carets, animations, and transitions through
  `scripts/e2e/screenshot-stability.mjs`; that helper's unit test runs without Puppeteer,
  Chrome, or a build, and proves a shot never happens while the font is not ready. Before
  publishing it also prints the browser environment and a
  staged-vs-committed hash report. `scripts/screenshots.test.mjs` fails when a hook or
  slug it uses disappears, when a capture selector stops being exact or a hook gains a
  second owning module, when `clickText`/body-copy matching returns, when the README
  paragraph that documents the capture tool stops naming every committed capture, when
  the environment report/check mode stops being wired, or when a capture stops writing
  through the staging path. The request capture opens the thread's `data-view="transcript"`
  view, so the committed image shows the structured transcript with no terminal status,
  branch, Close, or Reopen chrome; a live harness TUI is never captured. The capture also
  refuses a missing, corrupt, or mismatched
  `src/web/dist/.build.json` or `src/server/dist/.build.json` before any image is
  written; `scripts/e2e/build-freshness.test.mjs` proves that policy and
  `scripts/e2e/build-manifest.test.mjs` proves the writer without a build, Puppeteer, or
  Chrome. Before capture,
  it also sweeps stale hidden `.staging-*` directories older than an hour from
  `docs/screenshots/`; `scripts/e2e/screenshot-siblings.test.mjs` proves the age gate,
  exact-prefix matching, and best-effort error handling without Puppeteer.
- **A moved screenshot pin is a deliberate recapture, not a refresh.** The capture runs
  its seed, spawned server, and browser at one fixture instant from
  `scripts/e2e/pinned-clock.mjs` (`PINNED_NOW`) and derives every seeded id from a stable
  label through `scripts/e2e/fixture-id.mjs` (`fixtureId()`), so wall-clock time and a
  fresh UUID cannot alter the committed images. Moving the pin, adding or renaming a
  `fixtureId()` label, or changing the locale/font/browser record in
  `scripts/e2e/capture-environment.json` (the bundled Inter, JetBrains Mono, Noto Sans
  Symbols 2, and Noto Sans Math faces, no host font package, `--lang=en-US`, the Chrome
  for Testing build) changes
  `docs/screenshots/*.png` on purpose. Capture the full set once, review it, and commit
  that single output; never land it as a routine refresh or let CI or a later run
  silently absorb the bytes. The visible Skills and Terminal root is a literal in
  `scripts/e2e/screenshot-fixtures.mjs`; a caller's `TMPDIR` is not part of the capture
  contract and must not move those paths. A coverage-only probe change may widen `fonts`
  without changing pixels; prove that with `git diff --exit-code -- docs/screenshots`
  instead of treating the record rewrite as a recapture. Prove determinism with
  `scripts/screenshot-byte-stability.mjs`,
  which captures twice into throwaway directories under different `TMPDIR` values and
  fails unless every PNG from the two runs matches, Help included;
  `scripts/screenshots.mjs --check-unchanged` compares a
  fresh capture with the committed set and writes nothing. A changed environment record
  still goes through `--accept-environment-change`; the result is one deliberate
  recapture, not churn.
- **Node 22.7.** `app.inject()` throws because `light-my-request` requires ESM-only
  `cookie` v2. Tests listen on port 0 and use `fetch`. Do not "fix" this by pinning
  `cookie`.
- **`ws` 8.23.1 requires a string `Sec-WebSocket-Version`.** `@fastify/websocket`
  11.3.7's `injectWS` sent that header as a number, so every test using it failed with
  `Unexpected server response: 400` once `ws` floated to 8.23.1. Keep
  `@fastify/websocket` at >= 11.3.8 and do not pin `ws` back to 8.23.0; real upgrade
  requests were never affected because Node sends string headers. The root `ws`
  devDependency stays a caret range (`^8.23.1`) because `scripts/screenshots.mjs` and
  `scripts/systemd-sandbox-probe.mjs` import it to carry auth cookies; it is a real
  direct dependency, not an exact version pin.
- **`NODE_ENV=production` hides devDependencies from npm.** The brain unit exports it and
  agent shells inherit it, so a bare `npm install` or `npm ci` installs production
  dependencies only: `typescript`, `vite`, `vitest`, ESLint, and the rest of the
  devDependencies never land. `npm run typecheck` then fails with `tsc: not found`,
  `npm test` with `vitest: not found`, `npm run lint` with `eslint: not found`, and
  `npm run build` cannot find `vite`/`tsc`. Recover with `npm ci --include=dev` (or
  `NODE_ENV=development npm ci`); a fresh `npm ci` under the inherited env prunes them
  again, so pass the flag every time. `npm config get omit` printing `dev` confirms the
  cause. Use `npm install --include=dev` when you are changing the lockfile, not for a
  fresh checkout. The root `typecheck`/`test`/`build`/`e2e` commands inherit the check
  from their workspace scripts; root `dev`, `npm run lint:js`, and `npm run lint:md` run
  `scripts/check-dev-deps.mjs` directly. Each prints this hint when a project-local
  binary is missing.
- **Native modules need a Linux toolchain.** `better-sqlite3` is v13 (N-API with bundled
  prebuilds, Node >= 22) and `node-pty` is 1.1.0, which ships no Linux prebuild and compiles
  on every install. `npm ci` also runs npm's implicit `node-gyp` pass for `better-sqlite3`
  even though it ships a prebuild, so `make`, `g++`, and `python3` are required on Linux.
  Python 3.14 needs npm >= 11.7 (bundled node-gyp >= 12); upgrade with
  `npm install -g npm@latest`. A full disk (`ENOSPC`) surfaces as a gyp `write` error, not
  as a disk error. `npm run check:native` reports both halves. npm 12 blocks dependency
  install scripts by default; npm 11.16+ warns by default (the warning title is
  `allow-scripts` through 11.18 and `install-scripts` from 11.19). The root `package.json`
  `allowScripts` policy pins `better-sqlite3@13.2.0`, `esbuild@0.28.2`, and
  `node-pty@1.1.0`, so a clean `npm ci --include=dev` runs their scripts on both majors.
  Bumping one of those packages changes its pinned key: update the matching
  `allowScripts` entry in the same change, or npm 11 warns and npm 12 skips the script.
  npm 11.19.1 prints
  `npm warn install-scripts 3 packages have install scripts not yet covered by allowScripts:`
  (advisory; the scripts still ran). npm 12 prints
  `npm warn install-scripts 3 packages had install scripts blocked because they are not covered by allowScripts:`
  and skips them. Recover with `npm install-scripts ls`, then
  `npm install-scripts approve <pkg>` to write the pinned entry, then `npm rebuild <pkg>`
  for the current tree or `rm -rf node_modules && npm ci --include=dev`, and confirm with
  `npm run check:native`. Approval alone does not execute the script. Do not pass
  `--allow-scripts` to a project-scoped install, which rejects it; the policy belongs in
  `package.json`. Puppeteer is intentionally not in the policy: it is installed with
  `--no-save`, and the screenshot/UI-smoke flows install the browser explicitly.
- **systemd user units need a user manager.** In a non-login shell set
  `XDG_RUNTIME_DIR=/run/user/<uid>` before `systemctl --user`. Linger starts the user
  manager at boot; the brain's unit is in `deploy/`.
- **macOS temp paths differ**: `os.tmpdir()` returns `/var/...` while `git rev-parse`
  returns `/private/var/...`. Compare real paths or existence, never strings, in
  worktree code.
- **The remote is public.** Anything you commit is published. Do not add internal host
  names, auth providers, or account identifiers. `AGENTS.md`, docs, and code comments
  are all public.

## Invariants

1. **Transition table is data.** Add states in `domain/request.ts`; never branch on
   state elsewhere without going through `canTransition`.
2. **`__kb__`, `__master__:<cellId>`, and `__summary__:<cellId>` are sentinel session
   ids with no rows.** A cell master uses `__master__:<cellId>`; the bare `__master__`
   is not a session and unassigned work has no master. The internal
   `__summary__:<cellId>` generator writes scorecards and is not exposed as a chat.
   Routes special-case them before touching the request repository. All reserved
   sessions are read-only; the master scope gets board read tools in addition to the KB
   tools.
3. **MCP tool names must match the harness allowlist.** Registering a tool does not
   grant it. Build the string with `mcpTool()` from `mcp/identity.ts`, add it to
   `REQUEST_TOOLS`, `KB_TOOLS`, `MASTER_TOOLS`, or `SETUP_TOOLS` in
   `clarify/harness.ts`, or the Claude agent cannot call it under auto-approve. OpenCode
   request sessions use `--auto`; its read-only/setup sessions use explicit deny
   permissions. The bundled server key is `aps`; "harness" is the agent adapter.
4. **One turn at a time per id.** `start`/`send`/`dispatch`/`finalize` return the
   existing `LiveTurn` while one is in flight. Do not start a second.
5. **A finished turn is dropped.** `attach()` returns false after completion; clients
   fall back to `GET /clarify`.
6. **Agent status is independent of state.** `working` on turn start, `idle` plus
   `unchecked` on finish, cleared by `/seen`.
7. **Terminal transitions dispose.** `done` and `dropped` must call `engine.dispose(id)`,
   which kills the child, removes the worktree, and then retires a legacy `sbox/<id>`
   ref once the checkout is gone. A startup/hourly sweep catches terminal rows left by
   older builds or a transient git failure; cleanup is best-effort and must never fail
   the transition. `npm run migrate:branches` remains the dry-run/manual recovery
   command. Orphan `sbox/*` refs require `--prune-orphans`, are archived under
   `refs/sbox-pruned/` before deletion, and are never touched while checked out.
8. **Plugins contribute skills and commands only.** `install` strips `hooks`,
   `mcpServers`, `hooks/`, and `.mcp.json`. Never re-add them.
9. **Guards at the boundary.** zod validates HTTP and MCP input. Repositories trust
   their arguments. No route reads `request.body` without a schema. A non-null `cellId`
   is checked against `CellRepository` before it is written.
10. **The SPA imports the pure server contract.** `src/web/src/types.ts` re-exports
    `domain/request`, `domain/sessions`, `master/types`, `plugins/types`, and
    `clarify/models`. Keep those modules free of Node imports so Vite can bundle them; do
    not restate workflow tables, session ids, or request shapes in the SPA.
11. **Process segments are data.** `process.json` is the global template. A cell can
    store its own snapshot in `cells.process_json` and an optional
    `master_interval_minutes`; its master uses that policy and ticker, or the global
    template and interval when absent. The master evaluates enabled schedulable segments
    from the right of the pipeline to the left (`merge` first, `intake` last), uses the
    segment prompt, and advances only on the exact marker through `canTransition`.
    Finalize is manual-only and is never scheduled, whatever `finalize.enabled` says. Do
    not hardcode a prod/review rule in a route or UI.
12. **Master chats and notes are per cell.** `masterSessionId(cellId)` returns
    `__master__:<cellId>`. Unassigned requests have no master and no chat; notes from a
    cell cycle go only to that cell’s session.
13. **Stop keeps the session.** `Engine.cancel` kills the child, resolves the turn, and
    finishes with the partial transcript; it does not clear `session.json`, so the next
    message resumes. Stop clears the client queue; normal completion drains it in order.
    Queues live per request under `aps-queue:<id>`; a queue written by the old
    `sbox-queue:<id>` key is adopted once on load, copied to the new key, and removed.
    A restored queue waits for the `/clarify` snapshot to say whether a turn is live, so
    a reload mid-turn drains only after that turn's `done`. `POST /clarify/send` refuses
    with `409 turn_active` while a turn runs; the client requeues the text at the front
    and reattaches instead of surfacing an error. Every outbound message is journaled
    under `aps-queue-inflight:<id>` before its POST starts: a queued item is claimed from
    storage under a Web Lock first, so two tabs cannot deliver it twice (without Web
    Locks one tab still drains, but the cross-tab guarantee is lost), and a direct
    composer send journals itself as `kind: "direct"` without touching the queue. A claim
    clears when the send is proven accepted and is reconciled against the `/clarify`
    transcript on the next mount, so a tab crash does not lose a queued or directly typed
    message. Queue and direct claims reconcile separately, so one kind never deletes the
    other.
14. **Dispose ends a live turn.** `Engine.dispose` kills the child, marks the turn
    cancelled, and finishes it so the partial transcript is saved; never delete a live
    turn's maps without resolving its promise. `finishTurn` is the single settlement
    point and resolves `turn.promise` in a `finally`, including when `runTurn` throws an
    engine exception. `Engine.discardSession` is the cell-delete variant: cancel, wait
    for the `runTurn` continuation, then remove the reserved session directory and
    refuse new turns for that id.
15. **Finalize stays human-gated.** `intake` and `finalize` cannot auto-advance; indexing
    into the KB is a human action. The master never schedules a finalize turn, even when
    an old policy says `finalize.enabled: true`; a person presses **Finalize** to propose
    the digest. The Finalize column's **Index all** is an explicit
    human bulk action: keep it scoped to `finalize` and skip working requests or requests
    with no digest instead of closing them silently. Do not add an automatic finalize
    transition without an explicit indexing path.
16. **Follow-ups are deduplicated.** A `FOLLOW-UP:` line creates one request per source
    request/title; the `followup` event is the dedupe key. `master_events` retention and
    cell deletion never delete `followup` rows, so pruning activity or deleting a cell
    cannot resurrect a duplicate.
17. **Terminal sessions are daemon-owned and visible.** The detached
    `agent-process-segments-terminal.service` owns the PTYs; the brain never spawns it
    and never sends close-all on shutdown. A WebSocket attaches/detaches; it must never
    kill the PTY on close. Hide detaches, an explicit close kills, and
    `GET /api/terminals` lists every session. Auto-open uses the atomic
    `POST /api/terminals/ensure` (a daemon/store `ensure` op), so two tabs share one
    shell instead of each creating one; the creator's unmount cleanup is conditional and
    never kills an attached session. The panel disables `+` while its initial
    `ensure`/load or a create is in flight and coalesces repeated create clicks, so
    auto-open and an explicit create cannot race into two shells; after the panel is
    idle, `+` remains additive. Only the tab in the focused browser window may size a
    shared PTY; a visible but unfocused tab never resizes it. After `+` creates a shell,
    the panel re-reads `GET /api/terminals` so exited tabs evicted at the cap disappear
    immediately. Open panels announce create/close/ensure through the same-origin
    `aps-terminal-sessions:v1` ping and also reconcile every 5 s while visible (with an
    immediate visible/focus refresh); the read-only poll pauses while hidden, is quiet on
    failure, and keeps the active session when it still exists.
    `GET /api/terminal` reports the total, live, and exited counts, and the sidebar badge
    names exited sessions rather than hiding them. When unavailable it also reports
    `unavailableReason` (`'disabled'` or `'daemon-unavailable'`), so the restored-panel
    notice can distinguish a deliberately disabled install from a daemon outage. At the
    four-session cap, create evicts exited sessions oldest-first and refuses with an
    actionable error only when all four are live. Keep scrollback bounded and the UI
    desktop-only; `APS_TERMINAL=0` disables creation and `APS_TERMINAL_DAEMON=0` is only
    the local in-process escape hatch. The terminal API and socket use the exact Host
    allowlist and the same-origin guard: an unknown `Host` gets `403 forbidden_host`
    before attach, and a foreign browser `Origin` is rejected. There is no in-process
    operator auth (D160). A non-loopback bind requires `APS_ALLOW_REMOTE_BIND=1`.
18. **Concurrency is per cell, and cycles are bounded.** The master counts `working`
    requests in the cell and stops starting turns at `max_concurrent` (default 3). Each
    cycle selects at most that spare capacity, latest schedulable segments first and
    oldest request first inside a segment; it must not scan or note every queue.
    Unassigned requests are manual-only and never enter a bucket.
19. **Cell model/effort are fallbacks.** A turn uses the request’s model/effort first,
    then the cell defaults; persist cell changes on the cell, not in memory.
20. **Usage is recorded after completion; reported cost wins; retention and budgets are
    advisory.** Parsers expose a normalized `TurnUsage`; the engine writes one
    `usage_events` row only when the harness emitted a final event and reported usage.
    Cancelled, timed-out, and usage-less turns write nothing. `usage_events.cost_usd` is
    harness-reported only and is never rewritten. An unreported turn may be estimated at
    query time from the exact model's latest `model_pricing` row with
    `effective_from <= created_at`; prices are explicit USD-per-million rows with a
    source, and an unmatched model stays unpriced, never zero. Claude reports cumulative
    usage on resumed sessions, so persist the last cumulative totals in `session.json`
    and record per-turn deltas. Human TUI usage is a separate `human_tui` source captured
    from completed harness log entries; it never writes a segment turn, and Claude's
    capture advances the same cumulative baseline before the next resume.
    `usage.retentionDays` (default 90, `0` = keep raw forever)
    drives the startup/hourly retention job. That job first rolls raw days into
    `usage_daily` in bounded UTC-day chunks, advances the `usage_rollup_state` watermark
    atomically with each chunk, and only then deletes raw rows strictly before the
    day-aligned cutoff; delete usage rows and segment cycle-time rows only through that
    job. The same pass deletes closed segment visits and completed turns older than the
    window; an open visit is never pruned, and cycle time has no rollup, so its all-time
    view covers the retained window. Queries read raw rows at
    or after the watermark and daily rows before it, so all-time totals never double count
    or lose history. Daily estimates are
    frozen at rollup time; raw days keep query-time estimates. Budget status reads
    `UsageRepository.totals` (the same merged view). Advisory status and alerts compare
    reported cost only; opt-in hard caps compare reported plus estimated cost and mark
    unpriced spend as a lower bound. Strict caps can also refuse work while any turn is
    unpriced. Do not add guessed prices or partial usage writes.
    External delivery, a hard-cap snooze/replay, and pricing maintenance at
    scale follow `docs/09-backlog.md`. First-turn prompt builders keep the shared,
    cacheable role prefix ahead of all per-request ticket data; never put request ids,
    titles, branches, cell context, or other volatile text in the stable region.
21. **Merge is serialized.** The optional `merge` state defaults to `maxConcurrent: 1`;
    the master must check segment caps in addition to the cell cap. Its prompt rebases,
    tests, and pushes one request at a time before advancing to Finalize.
22. **Wizard chat can edit its draft.** `__setup__:<draftId>` has no request row; setup
    scope gets only `Read` plus `get_cell_draft`/`update_cell_draft`, not board/KB tools.
    The bundled `aps` MCP server uses `codemode: false` so calls are visible tool cards.
    The prompt and tool errors carry `SEGMENT_FLOW_GUIDE`; prefer one `segmentUpdates` update
    per segment. The chat refreshes the form after each successful update. The draft is
    server-backed, validated, deleted on close, and any live turn is stopped. An enabled
    intake prompt is included in the first clarification turn.
23. **Errors go through the error sink.** Use the injected `ErrorSink` on genuine failure
    paths; it appends NDJSON to the XDG state log and must never throw. Keep context to
    ids/method/URL, never prompts, bodies, transcripts, tokens, or secrets. Expected 4xx
    responses stay out of the file.
24. **Skills are prompt instructions, not CLI slashes.** Discover them from the standard
    OpenCode/Claude directories (`docs/11-skills.md`). The composer may show `/name`, but
    sending it must translate to `Use the <name> skill now…`; only plugin commands may be
    sent as raw slash commands.
25. **Help docs are manifest-only.** Add pages to `src/server/src/docs/manifest.ts`; the
    server reads that list through `docs/service.ts`. Never join a user slug onto a
    filesystem path. Assets are limited to `docs/screenshots/**` and the MIME types in
    `src/server/src/docs/assets.ts`; a served page may reference only those assets. An
    empty docs directory must render the unavailable state, not an error.
26. **Brain agent runs are non-interactive.** Never allow a harness to wait for a UI
    question. OpenCode's `question` tool is denied in every scope; prompts must ask in
    plain text. The setup chat answers simple messages directly instead of touring tools.
27. **Waits are bounded.** Every turn has a ceiling: the cell's `turnTimeoutMs` when set,
    otherwise `config.turnTimeoutMs` (`APS_TURN_TIMEOUT_MS`, default 30 minutes, shared
    1 s–4 h bounds). A timeout must emit `error` naming the value and the request or
    session, finish with `done`, kill the child, and log `engine.timeout`. Harness MCP
    calls must time out with an `isError` result. Wizard draft sync failures belong inline
    in the modal, not only in the page-level banner.
28. **NDJSON POSTs must declare JSON.** `streamNdjson` sets
    `content-type: application/json` whenever it sends a body. A browser string body
    otherwise becomes `text/plain` and Fastify rejects the chat action validation.
29. **Model defaults are brain-level.** `APS_DEFAULT_MODEL` applies when neither the
    request nor its cell names a model. OpenCode defaults to
    `opencode-go/deepseek-v4.1-flash`; do not silently fall back to its slower free tier.
    Expose the default through `GET /api/models` so the wizard can show it.
30. **The master starts a batch and returns.** `runBucket` selects up to the cell’s spare
    concurrency, counts already-selected candidates against segment caps, starts the batch
    with `Promise.all`, records the prods, and returns. Completion handling (transcript,
    follow-ups, marker advancement) runs in background promises and mutates the cycle
    result/events. Do not block the cycle on `turn.promise`; per-cell scheduler
    coalescing still prevents overlapping dispatch cycles. A tick that lands during an
    active cell cycle is skipped and retried on the next interval.
31. **Scorecards are observational and separate from the master.** The summary service
    gathers facts, writes one `cell_summaries` row, and never transitions requests or
    writes to `__master__:<cellId>`. Generation uses `__summary__:<cellId>` with the
    read-only master tool scope. Keep the schedule in `summary` settings, throttle
    generations to one at a time, and back off failures instead of scanning every 30 s.
    If OpenCode reports that a resumed summary session's recorded directory is gone,
    forget the saved session id and retry once as a fresh session; other failures keep
    the normal backoff.
    `retention.cellSummariesDays` (default 90, `0` = forever) prunes older report rows
    but always keeps the newest row per cell, so `latest()` and the scheduler's due-ness
    never flip to "never summarized".
32. **Harness choice is per cell or request and pinned per session.** A request session
    uses `requests.harness`, then its cell's `cells.harness`, then `config.harness`.
    Cell masters and summary sessions use their cell; setup, KB, and unassigned
    sessions use the process default. `session.json` stores the harness with the session
    id and usage, and an id from another adapter is never resumed. A cross-harness
    request skips the cell's model and effort defaults, and a patch that changes the
    effective harness clears a stale request model unless a replacement is supplied.
33. **Auto-compaction is harness-native and per cell.** A request session compacts at
    its cell’s `autocompactPercent` (default 80, range 1–99); unassigned requests use 80.
    Pass it into OpenCode as `compaction.buffer: "<100 - percent>%"` with `auto: true`,
    and into Claude as `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` plus
    `autoCompactEnabled: true`. Note that Claude cannot raise its built-in threshold.
    KB, master, setup, and summary sessions keep the harness/global behavior.
34. **Hard spend caps are opt-in admission checks and in-flight stops.**
    `budget.pauseOnExceeded` and `cells.pause_on_exceeded` default false. Cap spend is
    reported plus estimated cost; warning thresholds and acknowledgement never pause.
    `budget.pauseOnUnknownCost` and `cells.pause_on_unknown_cost` add a strict mode that
    pauses while any current-month turn has neither a reported nor an estimated cost, even
    below the budget. A reached cap wins the reason (`cap_reached` over `unknown_cost`);
    strict mode is inert without `pauseOnExceeded` and a budget. Adding an effective-dated
    price, clearing the budget, disabling enforcement, or a new UTC month resumes; raising
    a budget does not clear an unknown-cost pause. A ledger read failure still fails open
    and is logged. An overall pause refuses every new agent turn and stops every live one;
    a cell pause is cell-scoped for both. Check admission before `clarifyStarted`, state
    transitions, `agentStatus`, session writes, or spawning. `SpendCapEnforcer.check()` runs
    after a usage row is written and after budget evaluation: it cancels paused-scope turns
    through `Engine.cancelForSpendCap`, which keeps the saved session, appends a `⏸`
    transcript line, and emits `paused` before `done`. A cap stop records
    harness-reported usage it already has; user stop, dispose, and timeout still write
    none. Master/summary schedulers skip paused cells without failure backoff and never
    advance or write a scorecard from a stopped turn. Refuse with `SpendCapError` / HTTP
    `409 spend_cap` carrying the reason; never log an expected refusal or cap stop as an
    error. A time-boxed override (`spend_cap_overrides`) releases the admission refusal
    and suppresses the in-flight stop for its scope: an overall override admits and keeps
    every scope, a cell override admits only its cell, and neither changes `paused`,
    `pauseReason`, alerts, or the budget. Overrides are clamped before the next UTC
    period, are revocable, and must fail open if the override store cannot be read. A
    grant does not re-run evaluation: it only relaxes admission and cannot require a stop,
    and statuses are read live. A revoke does re-run evaluation so the enforcer stops live
    turns in a scope that is still over its cap; an expiry refuses new turns at once and is
    observed by the next evaluation (within 60 seconds). Retained rows are also readable
    through a read-only history route/card; state is derived at read time
    (`revoked` > `expired` > `active`), `extended_at`/`extension_count` move only when a
    re-grant pushes the expiry later, and history never changes budgets, alerts, pauses,
    admission, or enforcement.
    `active` is a lifecycle state, not proof the scope is still a configured hard cap.
    When `notifications.events.spendOverrides` is enabled, a grant or extension while the
    scope is still `paused` and an expiry that leaves it `paused` with no other active
    override are delivered as `spend.override` events (granted/extended/expired). A
    revoke, a pre-authorized grant while not paused, and an expiry still covered by
    another override do not notify. Expiry is observed once via
    `spend_cap_overrides.expiry_handled_at` on the next evaluation; a later extension
    clears it. The overall-scope event is not cell-filtered by event routes. This is
    advisory only: it never changes budgets, alerts, pauses, admission, or the banner.
    Retained override rows are pruned by the startup/hourly `DataRetention` pass under
    `retention.spendCapOverridesDays` (default 400, `0` = forever): delete by
    `period_start` in whole UTC budget months, never prune the current month, and rely on
    `idx_spend_cap_overrides_period` rather than adding a `created_at` index.
35. **Alert delivery is advisory, idempotent, authenticated, and auditable.** One
    `budget_alert_deliveries` row per `(alert_id, destination_id)` is the dedupe record;
    never send a delivered alert twice. Webhook/email destination ids are their channel
    names; chat ids are `<provider>:<channelId>`. Rows carry the `destination_hash` they
    were enqueued under so a URL/format/secret or bot-token/channel change skips pending
    rows instead of sending them with new credentials. Each row also snapshots its alert
    (`scope`, `scope_id`, `threshold`, `alert_at_percent`, `budget_usd`, `spend_usd`,
    `unknown_cost_turns`, `alert_period_start`, `alert_created_at`,
    `alert_acknowledged_at`) at enqueue; the snapshot is immutable except for the ack
    stamp, and history never joins `budget_alerts`. There is deliberately no foreign key to
    `budget_alerts`, so deleting an alert leaves history behind; a pending row whose alert
    is gone is marked `skipped` by the drain and is never sent. Slack returns HTTP 200 with
    `{ok:false}` for failures, and Discord rate limits put `retry_after` in the body; both
    are classified explicitly. Delivery retries are bounded, failures go to
    `budget.notify` with ids only, and a notifier failure must never throw into budget
    evaluation, an HTTP handler, or a turn. Tests inject the sender; no external network
    traffic. Delivery history is a read-only view that never returns a destination,
    secret, recipient, or payload. Manual resend only re-queues `failed`/`skipped` rows for
    an unacknowledged current-month alert on an enabled, configured channel; it re-stamps
    the destination and preserves the one-row-per-alert dedupe. A delivered row is never
    resent. A row whose alert was deleted returns `409 alert_deleted` and can never be
    resent. Resend failures reuse `budget.notify` with delivery/alert ids and phase only.
    Operational events use the sibling `notification_event_deliveries` outbox, keyed
    `UNIQUE(dedupe_key, channel)` with a configurable failure window, drain through
    `notifications/service.ts`, and send classification-only payloads to the enabled
    webhook/email routes. Failed request turns, master errors, scorecard failures, and
    spend-cap override transitions are the event kinds; a scorecard cap stop, the
    already-running guard, and a deleted cell do not notify. The `kind` CHECK is extended
    by a one-time table rebuild in `db.ts`.
    Both outboxes feed one read-only history with a `source` discriminator; event rows
    expose only the safe title/text, classifications, ids, cell name, and occurrence
    time, never the raw payload. The shared resend route looks up either row; event
    resend additionally requires the kind/channel route flag and returns
    `event_disabled` when it is off, so a per-event opt-out is never bypassed. The window
    is an epoch-anchored tumbling bucket (`notifications.events.coalesceMinutes`, default
    60, allowed 1–1440), and the key includes its length and start. Optional
    `notifications.events.routes` entries limit a kind/channel to exact cell ids; no entry
    for that pair means every cell. Narrowing a route skips pending rows for excluded
    cells, and routes/windows never backfill. A delivered event is never resent; event
    failures use `notifications.event` with ids and a short reason only.
    `retention.budgetAlertsDays`
    (default 400, `0` = forever) prunes terminal delivery rows and acknowledged alerts in
    the hourly `DataRetention` pass. The effective cutoff is capped at the current UTC
    period start, so the current month is never pruned: a delivery row is the idempotency
    record and an acknowledged alert suppresses a lower-severity alert in the same
    period. Never prune `pending`/`delivering` rows, and never delete an unacknowledged
    alert through retention; reconciliation owns those. Deleting an expired acknowledged
    alert leaves its snapshotted delivery history in place; terminal delivery rows are
    bounded by the same retention setting, and orphaned pending rows are skipped by the
    notifier drain. `retention.notificationEventsDays` (default 400, `0` = forever)
    bounds terminal `notification_event_deliveries` rows in the same hourly pass; never
    prune `pending` or `delivering` event rows, and rely on `created_at` with no
    period cap because the dedupe window is at most one day while retention is whole
    days.
36. **Request workdirs are owner-only.** `$APS_DATA_DIR/requests` and each per-session
    workdir are `0700`; `transcript.json` and `session.json` are written atomically as
    `0600` through `writePrivateFile`, and the dirs through `ensurePrivateDir`. A loose
    workdir or file left by an older version is repaired on the next write. Existing
    installs are repaired in bulk with `npm run repair:permissions` (dry run by default;
    `--apply` to change); it tightens only the known `requests/` artifacts, never
    recurses into `cwd/` checkouts, and refuses a symlinked `requests/` root with exit 1
    instead of chmodding through the link (D135). Never write conversation state with a
    bare `writeFileSync`; transcripts can contain tool output and secrets.
37. **A harness-reported error result fails the turn once, visibly.** A parser `error`
    event sets `turn.failure` (first one wins), broadcasts one `error`, persists one
    `⚠` line, and logs `engine.result` with session/harness ids. Do not re-broadcast it
    from `runTurn` or retry inside the turn. `error` results include `is_error: true` and
    `error*` subtypes. The warning text is the capped provider result, never a transcript.
    A harness stdin that closes while a write is in flight (EPIPE/ECONNRESET) is the same
    turn failure, not an unhandled process error: the Claude adapter listens for stdin
    errors and refuses writes to a destroyed or ended stream, reporting once through this
    path.
38. **Terminal request artifacts expire; live work never does.**
    `retention.requestArtifactsDays` (default 30, `0` = forever) deletes
    `requests/<id>/` only for `done`/`dropped` requests older than the window, never for
    a non-terminal request, a live turn, or a reserved session id
    (`__kb__`, `__master__:*`, `__summary__:*`, `__setup__:*`). Leftover
    `worktrees/<id>` are removed with `git worktree remove --force` (the branch is kept);
    a failed sweep is one `retention.artifacts` record, not a crash.
39. **The lint gate is zero-warning and guarded.** `npm run lint` composes
    `eslint . --max-warnings=0`, `bash -n` plus `shellcheck --severity=warning` over
    `deploy/*.sh` and `scripts/*.sh`,
    `actionlint deploy/ci-workflow.yml .github/workflows/ci.yml deploy/screenshot-smoke-workflow.yml`,
    the unit gate over `deploy/agent-process-segments.service` (`systemd-analyze verify`,
    the reviewed sandboxing directives, and the offline `systemd-analyze security`
    exposure ceiling), and
    `markdownlint-cli2 "**/*.md"`, so an ESLint or ShellCheck warning, a shell syntax
    error, a workflow error, a non-zero verify exit, any verify diagnostic naming the
    unit, a missing, changed, or forbidden hardening directive (forbidden boolean
    directives in any accepted spelling), a duplicate
    list-directive assignment, an exposure level above 4.8, or a Markdown finding fails
    the gate just like an error. The unit gate
    treats diagnostics as fatal because `systemd-analyze` exits 0 for unknown keys and
    invalid values, needs systemd 250 or newer for the security review (failing closed
    below that), is skipped with a visible line on non-Linux hosts, and fails on Linux
    when the tool is missing. The scripts, root lint devDependencies, flat-config scope
    (`src/**/*.{ts,tsx}` plus JS/MJS/CJS tooling and `.opencode` plugin sources,
    `dist`/`node_modules` ignored, unused suppressions fatal), the Markdown config
    (`.markdownlint-cli2.jsonc`: a 120-column prose cap with tables, fences, and headings
    exempt from MD013), the pinned actionlint CI install (v1.7.12 release with a SHA-256
    check; a missing local binary fails closed), the unit wrapper and parser test, the
    manual sandbox probe and its pure-helper test (never in lint or CI), and the
    CI lint step are guarded by `src/server/test/lint-gate.test.ts`,
    `src/server/test/dev-preflight.test.ts`, `scripts/verify-systemd-unit.test.mjs`, and
    `scripts/systemd-sandbox-probe.test.mjs`.
    The published `.github/workflows/ci.yml` copy is guarded against template drift by
    `src/server/test/ci-workflow.test.ts`.
    Do not weaken any of them without updating the guards and this invariant.
40. **SQLite files are owner-only.** `openDb` forces the database, `-wal`, `-shm`, and
    any `-journal` sidecar to `0600` on every open. The database is tightened before
    `journal_mode=WAL` so SQLite creates new sidecars with the same private mode, and a
    second pass repairs sidecars already on disk. A missing database parent is created
    `0700`; an existing parent (usually the repo/cwd) is never chmodded. `:memory:` keeps
    no files. A chmod failure propagates unless the caller explicitly opts out with
    `harden: false`. Maintenance paths that must not migrate use `openExistingDb`, which
    applies the same sweep before and after opening by default. A dry run passes
    `{ readonly: true, harden: false }`: SQLite cannot write content or recover/checkpoint
    the WAL, and no chmod is attempted, so an operator with read access can inspect a
    database they do not own. `--apply` opens read-write, keeps hardening, and still fails
    closed on a chmod error. This is not encryption at rest; root can still read the
    files.
41. **Never overwrite conversation state you could not parse.** A missing
    `session.json` or `transcript.json` is empty state. A file that exists but cannot be
    read (`EACCES`, `EISDIR`, ...), is invalid JSON, or has the wrong root shape is
    reported once per path per process as `engine.session.unreadable` or
    `engine.transcript.unreadable` with `session`, `file`, and a safe reason
    (`unreadable: <code>`, `invalid JSON`, `not a JSON object|array`), then moved to
    `<name>.unreadable-<timestamp>-<random>` (`0600`) before the next write. Reads
    return the empty fallback and never move or create a file. If the quarantine rename
    fails, skip the write and log `preserved: false`; never overwrite the old bytes. Do
    not log file contents, prompts, or raw parser text: transcripts can contain secrets.
    The bulk `npm run repair:permissions` scan stays exact-name and does not include
    quarantine files.
42. **Upgrade run directories and snapshots are owner-only.** `deploy/upgrade-vps.sh`
    creates (or tightens) every run directory to `0700`, and the `VACUUM INTO`
    `db-backup.sqlite` is forced to `0600`. A local `umask 077` covers creation, then
    `chmod` makes the result independent of the caller's umask and repairs a retried run;
    both fail closed. A missing `~/.aps-cutover`/`upgrades` ancestor chain is created
    `0700`, including on the internal `--run --run-dir` path when the clone is already
    at the target; an existing shared root is not silently chmodded by the deploy script,
    which instead warns (without failing or changing it) when that root is not `0700` and
    names `npm run repair:runs -- --apply` or `npm run repair:upgrades -- --apply`. The
    snapshot remains a normal, manually restorable SQLite database. This is not encryption
    at rest; older run directories, snapshots, and the shared root are tightened with
    `npm run repair:upgrades` (dry run by default; `--apply` to change), which scans
    `~/.aps-cutover` and `~/.aps-cutover/upgrades`, never follows a symlinked `upgrades/`,
    skips a symlinked root while still scanning through it, and never chmods `latest`.
43. **Only `db.ts` opens SQLite directly.** Under `src/server/src`, no other module may
    import `better-sqlite3` or construct `new Database(...)`. Production calls `openDb`;
    maintenance paths that must not migrate or reconcile a live brain call
    `openExistingDb`, which hardens the database and sidecars by default without touching
    schema or request state; `openExistingDb(dbPath, { readonly: true, harden: false })`
    is the non-mutating, non-chmodding open for dry runs that must inspect a database
    owned by another user. Test fixtures and the proof scripts are exempt because they use
    throwaway temp roots. `src/server/test/db.test.ts` guards the rule.
44. **The runtime dependency audit is high-severity and guarded.** CI runs
    `npm audit --omit=dev --audit-level=high` after `npm ci` and before lint, so a high
    or critical advisory in the production dependency tree fails the build; dev-only
    advisories are reported but do not gate. The step is fail-closed (no
    `continue-on-error` or shell fallback), and its exact command, runtime scope,
    threshold, and order are guarded by `src/server/test/ci-workflow.test.ts`. Do not
    weaken any of them without updating the guard and this invariant.
45. **Cutover evidence is owner-only.** `deploy/cutover-vps.sh` creates (or tightens)
    every cutover run directory under `~/.aps-cutover/runs/` to `0700`, on both the
    detached launch and the internal `--run --run-dir` path. A local `umask 077` covers
    creation, including a missing `~/.aps-cutover`/`runs` ancestor chain, and a
    `point_latest` root mkdir; existing ancestors are left alone. The explicit `chmod`
    makes the leaf independent of the caller's umask and repairs a retried run; mode
    failures fail closed. Files inside keep their current modes because the directory is
    the protection boundary. The shared `~/.aps-cutover` root is `0700` too: a missing
    root is created that way, and an existing root is repaired explicitly with either
    `npm run repair:runs` or `npm run repair:upgrades` (dry run by default; `--apply` to
    change). A deploy run warns when an existing root is not `0700`, naming those repair
    commands and leaving the mode unchanged; a symlinked root is reported, never followed.
    `repair:runs` tightens the root, `~/.aps-cutover/runs`, and each direct run
    directory, one level deep. It never follows a symlinked `runs/`, deletes, or reads run
    contents, and leaves `latest` and `upgrades/` alone; a symlinked root is skipped while
    `runs/` is still scanned through the link. `latest` needs no mode of its own because
    the `0700` root and its `0700` target run directory are the boundary. This is not
    encryption at rest.
46. **Documentation links resolve in Help.** Every local link, image, and `#fragment` in
    the root Markdown, `docs/`, `deploy/vps.md`, and `.opencode/skills` must resolve.
    `src/web/src/doc-links.test.ts` walks that corpus (`.git`, `node_modules`, and `dist`
    excluded), skips fenced blocks and inline code, and fails on a missing file, a path
    escaping the repository, a fragment on a non-Markdown target, an undefined reference
    label, or a fragment that is not an `extractHeadings` id for the target. Anchors are
    the in-app Help ids (h2/h3 only), not GitHub slugs, because Help renders these pages
    and assigns ids only to those headings. External schemes and bare `?query` targets are
    never fetched. The same test imports `HELP_MANIFEST` and checks links on pages that
    Help serves: a served page may only link another manifest page or a `?help=<slug>`
    target whose slug and `#fragment` exist in `src/server/src/docs/manifest.ts`, and the
    manifest itself must keep unique lowercase slugs, existing Markdown sources, and
    `slugForDocPath(source) === slug`. The SPA's own Help targets live in
    `src/web/src/links.ts` (`SPA_HELP_TARGETS`), and `checkSpaHelpLinks` requires every
    declared slug to be a `HELP_MANIFEST` entry and every non-null anchor an
    `extractHeadings` id of that entry's source. It also rejects a literal `?help=<slug>`
    or a quoted `HELP_MANIFEST` slug anywhere else in `src/web/src` (comments included, so
    refer to the constant by name), because components must use the typed constants rather
    than duplicating a target; `docs.ts` derives the README alias from
    `GETTING_STARTED_HELP`. Served images and local non-Markdown links must resolve to a
    regular `docs/screenshots/**` file of a type in `src/server/src/docs/assets.ts`, and
    `resolveDocImage`/`resolveDocHref` must map it to the exact `/api/docs/assets/...` URL
    for that file; any other local target fails, so use an absolute URL or inline code.
    `checkDecisionEntries` also reads `docs/03-decisions.md`: every `D<n>` heading must be
    unique, and each entry may carry only one paragraph-leading `**Context.**`,
    `**Decision.**`, and `**Cost.**` paragraph; fenced code is ignored. Internal-only docs
    (`05-plan`, `06-refactor-audit`,
    `09-backlog`, `AGENTS.md`, skills) never render in Help, so a served page refers to
    them as inline code or an absolute GitHub URL. Run it alone with `npm run check:docs`;
    it is part of `npm test`, not `npm run lint`. External HTTP(S) destinations are
    checked only by the manual `npm run check:docs:external` (D124), which is never part
    of `npm test`, `npm run lint`, `npm run check:docs`, or CI.
47. **Workflow-file pushes need a `workflow`-scoped credential.** GitHub rejects a push
    that adds or edits a file under `.github/workflows/` from a token without the
    `workflow` scope (`refusing to allow an OAuth App to create or update workflow ...`).
    Run `npm run check:github-scope` before such a push: exit 0 is the only green light,
    exit 1 means a classic token is missing `workflow` or `repo`/`public_repo`, and exit 2
    means the credential could not be classified. The preflight is the only source of truth
    for the current scopes: do not assume the credential already carries `workflow`, and do
    not record the host's scope list in this file. From an interactive terminal run
    `npm run grant:github-scope`, which wraps
    `gh auth refresh -h github.com -s workflow` and re-verifies; outside a TTY it prints
    the command and exits 1 instead of blocking on the device-flow approval. An agent or
    other non-interactive caller can start the same flow without holding the turn open:
    `npm run grant:github-scope -- --device-code-file <path>` runs the refresh as a
    detached child, writes the one-time code and verification URL to `<path>` (JSON, mode
    0600) plus `<path>.log`, prints them, and exits 3 while approval is pending. A live,
    unexpired pending handoff is reused only when it names the same host and its recorded
    scopes cover every missing scope; a live handoff for another host or an incomplete
    scope set is refused with exit 2 and left in place because its code may still be
    usable. An older handoff is replaced even when its pid is still alive, because the pid
    may have been recycled and the device code expires after about 15 minutes. Relay the
    code to the account owner, then verify with `check:github-scope` (exit 0 only) and
    delete the handoff and log.
    Alternatively
    export `GH_TOKEN`/`GITHUB_TOKEN` with a classic PAT holding `repo` and `workflow` (or a
    fine-grained PAT with Contents and Workflows read/write). Do not add a deploy key,
    switch `origin` to SSH, or push through the API to work around the rejection; stop and
    report instead. The check lives in `scripts/check-github-scope.mjs` (tests in
    `scripts/check-github-scope.test.mjs`); the grant helper lives in
    `scripts/grant-github-scope.mjs` (tests in `scripts/grant-github-scope.test.mjs`).
48. **The suite stress run is fail-closed and leaves no suite or hog process behind.**
    `npm run test:web-stress` and `npm run test:server-stress` (`scripts/web-stress.mjs`,
    `--suite web|server`) run the full web or server suite `--runs` times (default 3)
    while `--hogs` busy-loop processes (default 4) compete. An iteration fails on a
    non-zero suite exit, a missing, empty, unparsable, or zero-test Vitest JSON report,
    or the per-iteration `--timeout` (default 600 s); the run also fails when a hog exits
    early. Do not turn any of those into a warning or a pass. Each iteration runs under
    `scripts/web-stress/suite-supervisor.mjs`, a detached group leader: the runner
    signals the recorded group on timeout or interrupt, and the supervisor SIGKILLs its
    own group when its parent disappears, so a `SIGKILL` of the runner cannot leave npm,
    its shell, or the Vitest workers running. Hogs are stopped on every exit path and
    each hog exits by itself when the runner dies; the `aps-web-stress-hog` and
    `aps-server-stress-hog` markers keep a leak findable. Keep all three layers. It is
    manual only: do not add it to `npm test` or CI, and keep its `node:test` guard in
    `test:e2e-env`.
49. **The three maintenance permission repairs share one engine.** `PermissionRepair` in
    `src/server/src/maintenance/permission-repair.ts` owns `PRIVATE_DIR_MODE`/
    `PRIVATE_FILE_MODE`, `formatMode`, the `lstat` and kind checks, the
    symlink/`ENOENT` policy, the dry-run counters, and the only `chmod` under
    `src/server/src/maintenance`. `repair-cli.ts` owns the shared
    `--apply`/`--dry-run`/`--help` parsing, the report, the exit code, the shared
    command runner, and the direct-run bootstrap. `repair-permissions.ts`,
    `repair-upgrade-permissions.ts`, and `repair-run-permissions.ts` only describe their
    trees. All three CLIs are usage text plus one command spec on `runRepairCli`;
    `repair:permissions` supplies only its `loadConfig()` data-directory resolver and its
    missing-root wording. Commands, flags, report format, exit-code mechanics, and
    traversal must not change; D135 changes only the result for a symlinked `requests/`
    root, which joins the symlinked `upgrades/` and `runs/` containers in being refused.
    A new repair uses the same scanner; the guard in
    `src/server/test/repair-permissions.test.ts` fails if another maintenance module
    mentions `chmodSync` or a CLI bypasses the shared runner.
50. **The SPA has no login gate.** `App` renders the operator shell directly; there is no
    status probe, token form, logout action, or auth-failure redirect. Authentication is
    delegated to the harnesses and the tunnel/SSO (D160). Keep the shared request path
    free of credential handling, and leave the Host and Origin guards to their own
    slice.
51. **The top-level shell owns the single deploy rollback.** `deploy/upgrade-vps.sh` and
    `deploy/cutover-vps.sh` keep `set -E` so a failure inside a shell function reaches the
    `ERR` trap, but the trap is inherited by the redirected `npm`/build/migration
    subshells. Both `on_error()` bodies therefore exit immediately with the failing status
    when `BASH_SUBSHELL > 0`, without logging or rolling back, so the parent reports the
    line once and rolls back once; both `rollback()` bodies are one-shot (`ROLLED_BACK`),
    and upgrade's `retention_after` keeps its `PRUNED`/`BASH_SUBSHELL` single-prune guard.
    Do not drop `-E` to simplify this: it would skip rollback inside functions. The
    build-failure cases in `src/server/test/upgrade.test.ts` and
    `src/server/test/cutover.test.ts` pin exactly one failure line, rollback, restore, and
    prune.
52. **The orchestration layer does not authenticate operators.** Auth belongs to each
    harness and to the tunnel/SSO in front of the loopback port (D160). There is no
    operator token, login endpoint, session cookie, or API/WebSocket auth guard. Keep the
    exact Host allowlist and the same-origin guard, and keep the bind loopback-only unless
    `APS_ALLOW_REMOTE_BIND=1` is set deliberately.

## Extension recipes

**Add an HTTP route.** Schema in `http/server.ts` next to its neighbours, handler that
calls a repository, then a test in `test/http.test.ts` over the socket. Error mapping is
central; throw `RequestError`, `CellNotFoundError`, or `PluginError` rather than sending
status codes by hand.

**Add an MCP tool.** Register it in `src/mcp/server.ts` with a zod raw shape and an
annotation, add `mcpTool('<name>')` from `src/mcp/identity.ts` to the engine allowlist,
then a test in `test/mcp.test.ts` asserting the recorded HTTP method, path, and body.

**Add a column.** Add it to `BASE_SCHEMA` and to `COLUMNS` in `db.ts`. Indexes go after
the migrations. Add a legacy-database test in `test/db.test.ts`, because that ordering is
where it broke before.

**Add a notification channel.** Reuse `budget_alert_deliveries` rather than a second
outbox: add the channel value, a destination identity, and a sender with the same
timeout/retry/error classification. Redact every credential from `redactSettings` (the
webhook secret, SMTP password, and Slack/Discord bot tokens are redacted today), never log
a URL, recipient list, channel ID, or secret, and inject the transport in tests. Webhook,
SMTP email, and Slack/Discord bots are the current budget channels; see
`usage/budget-chat.ts` for the chat payload/classification seam and `usage/budget-email.ts`
for nodemailer. Operational event notifications use the sibling
`notification_event_deliveries` outbox and deliberately route only to webhook and email;
add a new event kind in `domain/notifications.ts`, its `EventChannelSettings` pair, the
`EventRoute` kind union, the engine/master/summary hook that observes it, a `db.ts`
migration when the `kind` CHECK changes, and the safe history projection in
`notifications/service.ts` (ids/classification only, no raw payload). The coalescing
window is global to event notifications; per-kind windows are not supported.

**Add a scorecard fact.** Extend `SummaryStats` in `summary/types.ts`, fill it in
`collectSummaryStats`, and assert it in `test/summary.test.ts`. The prompt already points
the model at the snapshot; do not let it invent a number that is not in the JSON. If the
fact needs history the database does not have, scope a durable activity log instead of
reading transcripts.

**Change the agent contract.** Extend each harness parser with a fixture test, then
route the new event through `Engine.broadcast`. Nothing in a parser may touch a process
or disk.

**Add a harness.** Implement `AgentHarness` in `clarify/harnesses/<id>.ts` (`prepare`,
`spawn`, `createParser`, `probeModels`, `fallbackModels`), add it to `HARNESS_IDS` in
`domain/harness.ts`, register it in the cached registry in `clarify/harnesses/index.ts`
behind `APS_HARNESS` (legacy `SBOX_HARNESS` alias), and add prepare plus parser tests in
`test/harness.test.ts` and a stream test. Keep per-session files inside `session.dir`,
and pin `session.json` to the adapter id so a harness switch cannot resume the wrong
session.

**Add or change a process segment.** Update `process/definition.ts`, `process/defaults.ts`
(defaults plus prompt), the UI labels, and `test/process.test.ts`. Advancement must be a
legal `canTransition` from the segment’s state; `intake` and `finalize` stay manual. A
cell policy is a snapshot: edit `cells.process_json` through `PATCH /api/cells/:id`, not
by mutating the global file.

## Next units, in order

1. **Optional chaining.** A segment can advance a request but the next segment waits for
   its idle window; add a `chain` flag only if operators want same-cycle handoff.
2. **KB embeddings.** Search is now ranked literal terms (`GET /api/kb?q=`); semantic
   recall still needs an embedding provider.

## Conventions

- ESM, `NodeNext` resolution, and `.js` suffixes on relative imports in source.
- Repositories own SQL. Handlers own validation. The engine owns process and disk.
- Tests assert behavior a client can observe, not internal calls, except MCP where the
  HTTP request is the behavior.
- Server tests must not use wall-clock `setTimeout`/`setInterval` to wait; await an
  observable condition or use fake timers. A bounded fail-fast guard needs an adjacent
  `eslint-disable-next-line no-restricted-syntax -- <reason>` exemption; the
  `no-restricted-syntax` override in `eslint.config.mjs` enforces this for
  `src/server/test`.
- Commit each green unit. Message shape: `type(scope): subject`.
- `src/web/src` is linted with the `react-hooks` `recommended-latest` preset, and
  `--max-warnings=0` makes it fatal. Keep synchronous `setState` out of effect bodies:
  call a loader inside an async closure (`void (async () => { await load(); })()`) and
  never write state before its first `await`; reset state from a changed prop with the
  guarded render-phase adjustment (`if (seen !== prop) { setSeen(prop); ... }`) instead
  of an effect. Do not add a suppression to dodge these rules.
- Update `docs/02-status.md` in the same commit that changes what is built.
- The suite totals in `AGENTS.md`, `README.md`, and `docs/02-status.md` (cases, files,
  total) are guarded in two places: `test/doc-counts.test.ts` checks during `npm test`
  that the three docs agree, add up, and match the test files on disk, while
  `npm run check:test-counts` re-runs both suites and compares the case counts in CI.
  Refresh all five numbers and the `npm test` comment with
  `npm run check:test-counts -- --update` when the totals change; it applies the
  test-file counts from disk before running the suites, so adding or removing a test
  file does not block the refresh.
