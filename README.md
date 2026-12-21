# Agent Process Segments

Formerly Sandbox Harness.

A local Node/TypeScript brain that drives headless Claude Code or OpenCode sessions
through a request workflow. One origin serves the API, an optional SPA, and the websocket, so a
single port is all a tunnel needs.

`Agent Process Segments` is the product name; a *process segment* is one stage in a
cell's pipeline.

This repository is a rebuild from the system spec at commit `f849fed`. It targets the
same data model, state machine, HTTP surface, and wire contracts.

## Intended deployment and user flow

The intended setup is one always-on Linux VPS running the headless brain and agent
processes, with the SPA exposed only through a Tailscale tailnet. A phone or laptop joins
the tailnet, opens the SPA, and sends manual prompts while the VPS keeps working. The
brain binds loopback; Tailscale Serve is the audience gate. On the VPS,
`sudo tailscale serve --bg --https=443 http://127.0.0.1:7391` publishes the loopback
port to the tailnet; only devices on that tailnet can reach it. The full install, HTTPS,
verification, and reset steps are in
[`deploy/vps.md#tailscale`](deploy/vps.md#tailscale).

```mermaid
flowchart TB
  subgraph Devices["Operator devices on the tailnet"]
    Phone["Phone<br/>manual prompts, queue + stop"]
    Laptop["Laptop<br/>board, drawers, terminal"]
  end

  subgraph Tailnet["Tailscale tailnet"]
    Serve["Tailscale Serve<br/>HTTPS on the tailnet"]
  end

  subgraph VPS["Always-on Linux VPS"]
    Unit["systemd user unit<br/>agent-process-segments + linger"]
    subgraph Brain["Brain process"]
      HTTP["Fastify<br/>SPA + REST + NDJSON + WebSocket"]
      Masters["Cell masters<br/>one ticker per cell"]
      Engine["Engine<br/>persistent agent sessions"]
    end
    DB[("SQLite<br/>requests, cells, KB, events")]
    Work["Git worktrees<br/>transcripts + sessions"]
    Agents["Headless claude / opencode<br/>child processes"]
  end

  Phone -->|Tailscale VPN| Serve
  Laptop -->|Tailscale VPN| Serve
  Serve -->|loopback 127.0.0.1:7391| HTTP
  Unit --> HTTP
  HTTP --> DB
  HTTP --> Masters
  Masters --> Engine
  Engine --> Agents
  Engine --> Work
```

Typical session flow:

```mermaid
sequenceDiagram
  autonumber
  actor User as Phone or laptop
  participant TS as Tailscale Serve
  participant API as Brain HTTP/WS
  participant Cron as Per-cell master
  participant Agent as Headless agent session
  participant Store as SQLite + disk

  User->>TS: Open the SPA over the tailnet
  TS->>API: Proxy to 127.0.0.1:7391
  API-->>User: Board, chat, and current state
  User->>API: Manual prompt, queue another, or Stop
  API->>Agent: Start or resume the request session
  Agent-->>API: NDJSON text and tool events
  API-->>User: Live stream
  Cron->>Store: Read cell policy and due work
  Cron->>Agent: Start, prod, or advance a process segment
  Agent-->>Cron: Final text with the ready marker
  Cron->>Store: Transition, event, and per-cell master note
  User->>API: Return after sleep or reload
  API-->>User: Rehydrate snapshot, reattach if a turn is live
```

The phone is a controller, not the worker. It can disconnect, reload, or queue a prompt;
the VPS keeps the session and the per-cell masters keep running. A request moves through:

```mermaid
flowchart LR
  Intake["Requests<br/>intake"] --> Plan["Plan"]
  Plan --> Implement["Implement"]
  Implement --> Review["Review"]
  Review --> Merge["Merge (optional, 1 worker)"]
  Merge --> Finalize["Finalize"]
  Review -.->|skip merge| Finalize
  Finalize --> Done["Done"]
  Review -.->|needs changes| Implement
  Plan -.->|needs rework| Intake
```

The deployment runbook is in [`deploy/vps.md`](deploy/vps.md); the operator workflow is
in [`docs/08-user-workflows.md`](docs/08-user-workflows.md).

## Screens

These screenshots use a staged demo board in an isolated temp database, not live data.
Each image shows one canonical state of an app page: the Floor, the cell master drawer,
the request drawer, Usage, Scorecards, Knowledge base, Skills, Config, the cell wizard,
the terminal panel, and Help. The staged fixtures include requests, usage rows, KB
entries, scorecards, model prices, plugins, and a live terminal session, so every page
has representative content without starting an agent turn.

The request drawer image shows the thread's **Transcript** view. A pinned capture cannot
reproduce a live harness TUI, so the structured transcript is the documented Thread state;
opening it hides the terminal's status, branch, and Close/Reopen controls, and the live
harness terminal itself is never captured.

Regenerate them against the built SPA with the optional Puppeteer tool:

```bash
npm run build
npm install --no-save puppeteer
node scripts/e2e/install-capture-chrome.mjs
node scripts/screenshots.mjs
```

The script starts its own brain and terminal daemon on a throwaway Unix socket, so no app
server or terminal service needs to be running first; it never attaches to the host's.
The daemon keeps the terminal capture on the default persistent backend. The Skills and
Terminal fixture root is pinned to `/tmp/aps-screenshots-demo` in
`scripts/e2e/screenshot-fixtures.mjs`, so `TMPDIR` chooses only the hidden
database/data/config tree and cannot change committed bytes. That root lives on `/tmp`, so
the capture host needs 256 MiB (268435456 bytes) free there even when `TMPDIR` points at
another disk. Before it sweeps stale staging directories, creates the hidden temp tree, or
takes the lock, it reads that filesystem with `statfs` and refuses read-only when less than
256 MiB is available, printing the pinned root, the probed filesystem, and the required and
available bytes; an unreadable probe refuses too instead of skipping the check. It never
relocates the root: `TMPDIR` cannot move it, and moving it is a recapture under
`--accept-environment-change`. One capture runs per host: it holds the sibling lock
`/tmp/aps-screenshots-demo.lock`, so a second run (including `--check-unchanged`,
`--output-dir`, or a capture spawned by
`scripts/screenshot-byte-stability.mjs`) exits non-zero naming the holder instead of
deleting the live run's fixtures. A lock left by a killed run is recovered once it is past
the lock's bounded age, with a visible `recovering stale lock` line. The capture removes
that root on every exit — a successful run, a failed run, and a `SIGINT`/`SIGTERM`
interrupt — and the removal before each run repairs a hard kill. Before it
removes or stages the demo board, it checks that the pinned environment requires the
daemon backend and keeps the socket inside the throwaway data dir, so a host service or
an inherited setting cannot silently satisfy the capture. Before every shot it blurs the
active element, clears any selection, and disables carets, animations, and transitions,
so interactive paint state cannot leak into the committed PNGs. Reruns are byte-compared
by SHA-256 across every committed capture, including Help.

The script refuses to run when either build is missing, corrupt, or no longer matches the
content-hash manifest written by `npm run build`; rerun `npm run build` rather than
capturing from a stale build.

Before capturing, it also removes stale hidden working directories older than one hour from
`docs/screenshots/`: leftover `.staging-*` capture directories. These are working
directories a hard-killed run can leave behind, never the committed PNGs, and the root
`.gitignore` ignores `docs/screenshots/.staging-*/`, so a leftover is never reported as
untracked or picked up by a broad `git add` before the next capture sweeps it.

The script exits non-zero when Puppeteer is missing, because a skipped capture is not a
refresh of the committed images. Rerun with `--allow-missing-puppeteer` only when you
mean to skip: it prints each image's timestamp so a stale capture stays visible.

Every capture is written to a hidden staging directory under `docs/screenshots/`, then
checked for the expected dimensions. Only after all eleven images pass does the script
replace the committed files; a failure or interrupt before that point leaves the old
images untouched, and a failure during the replace restores the previous set.

The clean-host proof runs from the `deploy/screenshot-smoke-workflow.yml` source template,
published byte-for-byte to `.github/workflows/screenshot-smoke.yml` with a
`workflow`-scoped credential. It runs daily, on manual `workflow_dispatch`, and on a pull
request labeled `screenshot-smoke`; installs a pinned Puppeteer and the Chrome for Testing
build through `scripts/e2e/install-capture-chrome.mjs` (which passes the recorded archive
SHA-256 to `@puppeteer/browsers` and fails on a mismatch). It installs no font package:
the SPA bundles Inter, JetBrains Mono, Noto Sans Symbols 2, and Noto Sans Math, and the
job removes any DejaVu package the runner supplies, fails if a DejaVu family survives,
proves the committed bytes reproduce twice in independent processes, runs
`scripts/screenshots.mjs --check-unchanged` against that font-free host, then runs
`scripts/screenshot-smoke.sh`. The smoke fails unless the capture logs its
persistent-daemon proof and rewrites the terminal capture during the run, and it refuses
a host that still has a DejaVu family. Reproduce it locally after the build and Puppeteer
install above:

```bash
./scripts/screenshot-smoke.sh
```

The browser, its archive, and fonts are pinned by `scripts/e2e/capture-environment.json`.
It records the approved Chrome for Testing build (`159.0.8154.59`, revision `1739869`),
the linux64 archive URL
`https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/linux64/chrome-linux64.zip`,
and its SHA-256
`90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423` under
`informational.chromeArchive`, the SPA's bundled font families in `fonts`, an empty
`informational.fontPackages` list, and the host details used to reproduce the baseline.
The SPA serves `Inter Variable` and `JetBrains Mono` from its own build for normal and
monospace text, plus the exact `Noto Sans Symbols 2` and `Noto Sans Math` subsets for the
symbols those faces lack. The `fonts` list is the exact union of every family Chromium
used for visible text on any captured route; every entry must be one of those bundled
faces, with no
host fallback such as `DejaVu Sans` or `DejaVu Serif`. The empty package list is
deliberate: the capture requires no host font package. Install that build with
`node scripts/e2e/install-capture-chrome.mjs` to verify the recorded archive while
downloading; a mismatch fails with the expected and actual hashes. A warm Puppeteer cache
reuses the installed browser without re-reading the archive, and the helper reports that
reuse instead of calling it a fresh proof. To prove the record on a warm cache, run
`node scripts/e2e/install-capture-chrome.mjs --verify`: it downloads the archive into a
fresh throwaway Puppeteer cache with `unpack: false`, re-checks the SHA-256, prints the
expected and actual values on a mismatch, deletes the download, and never touches the real
cache. The reuse message and the capture refusal hints print that command when the record
has an archive hash. `--verify` needs the network, so it is never part of `npm test`, lint,
or the default install path. The clean-host smoke remains the fresh-install-plus-capture
proof. The direct `npx puppeteer browsers install chrome@...` command installs the build
without checking the record's hash. The run resolves the exact build
from the Puppeteer cache, or from `APS_SCREENSHOT_CHROME_PATH` when you point it at an
existing copy. If that build is missing or unresolvable, the refusal prints the record's
archive URL, revision, and SHA-256; the host triple is used only for a bootstrap run that
has no record yet, whose refusal prints the full accept command with both archive flags.
Before the first shot
it visits every captured route, probes every visible text owner, and compares the Chrome
build, OS family and architecture, viewport scale, locale/timezone, the exact font family
union, and launch flags with the record; a mismatch prints every differing value plus the
pinned install command, archive URL and SHA-256, required font packages, and the deliberate
opt-ins, then refuses to capture or publish anything. The suggested accept command is
runnable as printed: it carries both archive flags when the Chrome version, platform, or
architecture changed, and stays plain for a same-build change.
`--accept-environment-change` is the deliberate opt-in: it recaptures and publishes every
image in one run and only then rewrites the record, so a failed run cannot leave a
fingerprint that describes unpublished images. A changed Chrome version, platform, or
architecture also needs `--chrome-archive-revision=<digits>` and
`--chrome-archive-sha256=<64 lowercase hex>`; the revision comes from Chrome for Testing's
known-good-versions JSON and the checksum from `sha256sum` on the downloaded archive.
`scripts/screenshots.test.mjs` fails when the README stops naming the record's version,
revision, checksum, or archive URL. Adopting a new environment makes the new images the
baseline, so review them and include the printed environment in the change description.

**A moved fixture pin is a recapture, not a refresh.** `scripts/e2e/pinned-clock.mjs`
fixes the one instant every capture renders, and `scripts/e2e/fixture-id.mjs` derives each
seeded id from a stable `fixtureId()` label, so a real date change or a fresh UUID cannot
alter the PNGs. Moving `PINNED_NOW`, adding or renaming a `fixtureId()` label, changing
the visible fixture root in `scripts/e2e/screenshot-fixtures.mjs`, or changing
the pinned locale/font/browser record in `scripts/e2e/capture-environment.json` therefore
changes the committed images on purpose: recapture the full set once, review it, and
commit that single output instead of treating it as a routine refresh or letting CI fix the
bytes. Prove the new baseline is deterministic with `scripts/screenshot-byte-stability.mjs`,
which captures twice into throwaway directories under different `TMPDIR` values and
fails unless every PNG from the two runs matches, Help included;
`scripts/screenshots.mjs --check-unchanged` compares a fresh
capture against the committed set without writing.

![Agent Process Segments Floor with staged tasks across Requests, Plan, Implement, Review, Merge, and Finalize](docs/screenshots/board.png)

*Floor: six process columns, cell filters, agent status, and unchecked-work markers.*

![Cell master drawer showing status, cron loop, prompts, scorecard, activity, and chat](docs/screenshots/master.png)

*Cell master drawer: status, cron loop, prompts, scorecard, activity, and chat.*

![Request drawer showing a review request's usage card, the thread's structured transcript, and the finalize digest](docs/screenshots/request.png)

*Request drawer: a review request with its usage card, the thread shown as the structured transcript, and the finalize digest.*

![Usage page with cost and token totals, the cost timeline, and per-cell and per-segment breakdowns](docs/screenshots/usage.png)

*Usage: totals, timeline, and per-model, per-cell, per-request, and per-segment breakdowns over 7 days.*

![Scorecards page with grouped persisted reports for each cell](docs/screenshots/scorecards.png)

*Scorecards: grouped persisted reports for each cell, with the period and layout controls.*

![Knowledge base with searchable approved digests beside the read-only KB chat](docs/screenshots/kb.png)

*Knowledge base: searchable approved digests beside the read-only KB chat.*

![Skills page listing installed plugins that contribute skills and slash commands](docs/screenshots/skills.png)

*Skills: installed plugins that contribute skills and slash commands.*

![Config page showing the model pricing table used to estimate unreported turn cost](docs/screenshots/config.png)

*Config: model pricing for estimates; earlier cards hold master, scorecard, retention, and delivery settings.*

![Cell wizard with populated defaults and the setup assistant mounted](docs/screenshots/cell-wizard.png)

*Cell wizard: a new cell's populated defaults with the setup assistant mounted.*

![Terminal panel with a server-owned shell showing staged output](docs/screenshots/terminal.png)

*Terminal panel: a server-owned shell that survives detach and reattach, shown with staged output.*

![Help Getting started page with the deployment flowchart, sequence diagram, and process-segment flowchart rendered by Mermaid](docs/screenshots/help-getting-started.png)

*Help Getting started: the deployment flowchart, sequence diagram, and process-segment flowchart rendered by Mermaid.*

The **Usage** page shows reported cost and, for turns a harness left unpriced, estimates
from the operator-maintained **Model pricing** table on the Config page. It also shows
provider-reported cache read and cache write tokens with a cache hit rate
(`cache read / (input + cache read + cache write)`; each cache value is a dash when no
turn reported that field, and the rate is a dash when no turn reported cache reads or
the denominator is zero), and breaks cost and cycle time down by cell and process
segment: wall-clock time includes waiting in the segment, active time counts only agent
turns, and every revisit is summed. Click a **By model** row to scope the whole page to
that model; the scope line names it and **Clear model filter** returns to all models.
`?page=usage&model=…` restores the scope, `?model=` selects the unknown-model bucket, and
changing the cell or segment keeps the model. Cycle time follows the model as well: each
segment visit's wall time is split across the models whose turns overlapped it, waiting
time follows the same shares, and a visit with no turn lands in the unknown-model bucket.
Turn models recorded before the model column existed are backfilled once from retained raw
usage rows; turns whose raw row was pruned stay in the unknown bucket. Budget status stays
overall/per-cell. The same retention window bounds the segment cycle-time ledger; cycle
time is not rolled up, so its all-time view covers the retained window while cost and
token history survive through daily totals. The request drawer's
compact **Usage** card shows the same cache read/write pair and hit rate for a single
request.
Reported cost is never overwritten; a turn with neither a reported cost nor an effective
price renders as unknown or as an explicit lower bound, never as zero.

## Requirements

- Node 22.13 or newer (Vite 8 and Vitest 5 already need 22.12; ESLint 10 needs 22.13).
- On Linux, `make`, `g++`, and `python3` for `node-pty`, which ships no Linux prebuild and
  compiles during `npm ci`; Python 3.14 needs npm 11.7 or newer. `npm run check:native`
  checks both native modules and the toolchain.
- `git` for per-request worktrees
- `claude` and/or `opencode` on `PATH` to run real agent turns. `APS_HARNESS` picks the
  brain default (legacy `SBOX_HARNESS` still works), and each cell can override it, so one
  brain can mix both. The core (database, workflows, HTTP, stream parsing) runs and is
  tested without an agent CLI.

## Quick start

```bash
npm ci --include=dev
npm run check:native
npm test
npm run e2e
npm run build
APS_DB=$PWD/agent-process-segments.sqlite node src/server/dist/app.js
```

The brain's systemd unit exports `NODE_ENV=production`, and agent shells inherit it, so
a bare `npm install` or `npm ci` installs production dependencies only and
`npm run typecheck` fails with `tsc: not found`. Use the `npm ci --include=dev` above
(or `NODE_ENV=development npm ci`); a fresh `npm ci` under the inherited env prunes
`typescript`, `vite`, `vitest`, and ESLint again, so pass the flag every time. Direct
workspace `test`/`typecheck`/`build`/`dev`/`preview` invocations, root `dev`, and
`npm run lint:js`/`lint:md` check for the project-local binaries first and print the
`npm ci --include=dev` hint if they are missing; root `typecheck`, `test`, `build`, and
`e2e` inherit that check from their workspace scripts. See the `AGENTS.md`
environment-facts bullet for the sibling failures and the `npm config get omit` check.

The brain binds `127.0.0.1:7391` unless `APS_HOST` / `APS_PORT` say otherwise. A
non-loopback bind is refused unless `APS_ALLOW_REMOTE_BIND=1`; the authenticated tunnel or
SSO in front of the port is the audience gate. The orchestration layer deliberately does
not authenticate operators: each agent harness owns its provider credentials, and the SPA
has no login screen (D160). Every request's raw `Host` must match an exact allowlist;
loopback, the concrete bind host, and `APS_ALLOWED_ORIGINS` hostnames are trusted, and
`APS_ALLOWED_HOSTS` adds public names. Tailscale Serve deployments must add their
MagicDNS name or the public URL gets `403 forbidden_host`. API and WebSocket requests with
a foreign browser `Origin` are rejected; set `APS_ALLOWED_ORIGINS` only for a proxy that
rewrites `Host` (Tailscale Serve preserves it).

The sidebar **Help** row renders the operator docs in-app from the same origin, including
the screenshots, with grouped navigation and `?help=<slug>` deep links. Served pages may
link only other manifest pages and reference only `docs/screenshots/**` images; other
local files are not served. A GitHub icon beside it links to the public source repository
in a new tab. The brain reads the docs from `APS_DOCS_DIR` (default `<cwd>/docs`), so ship
the `docs/` directory beside the build.

Agent turns are bounded by `APS_TURN_TIMEOUT_MS` (default thirty minutes, `1800000` ms;
allowed one second to four hours). A live but silent child is killed, and the visible
error names the configured value and the request or session id; recent stderr goes to the
error log. A cell can override the ceiling for its own request, master, and summary turns
with the **Turn timeout (seconds)** field in its editor; blank inherits the brain default.
A harness-reported error result (for example expired authentication or a rate limit) also
fails the turn with a visible `⚠` message instead of ending silently. Bundled `aps` MCP
calls time out after `APS_MCP_TIMEOUT_MS` (default 15 seconds).

`APS_HARNESS=claude` (the default) or `opencode` sets the brain default. Each cell can
choose its own harness in the cell editor; a cell with **Brain default** inherits this
value. A request can override its cell in the request drawer; the order is request,
then cell, then brain default. A cross-harness request does not inherit the cell's model
or effort, because those ids were chosen for the other adapter. `APS_CLAUDE_BIN` and
`APS_OPENCODE_BIN` point at each adapter's binary; `APS_HARNESS_BIN` remains a legacy
fallback for the default adapter only, and the adapter-specific value wins when both are
set. The legacy `SBOX_*` names still work. `APS_DEFAULT_MODEL` sets the default harness's
fallback model. OpenCode also has an implicit `opencode-go/deepseek-v4.1-flash` default;
Claude has none unless configured. OpenCode sessions ignore `OPENCODE_CONFIG` and
`OPENCODE_CONFIG_CONTENT`: the harness strips both from the child environment and warns
once if either is set, because OpenCode layers them above the generated config and an
inline value could replace the bundled `aps` server. Put user settings in the OpenCode
config directory instead.

Project `opencode.json`/`opencode.jsonc` and `.opencode` config in the repo are ignored
for harness sessions: the child sets `OPENCODE_CONFIG_PROJECT_DISABLE=1`, so a checked-in
file cannot replace the bundled `aps` server or re-enable a read-only deny. The harness
names an ignored file found at the session cwd or an ancestor once on stderr (path only)
and never reads or logs its settings. Use the global OpenCode config directory for
settings you want the harness to apply.

App settings live in `config.json` (`APS_CONFIG`) and are edited on the Config page. Each
block and notification channel validates on its own; an invalid one falls back to that
block's defaults, is reported as `settings.invalid`, and the Config page names it in a
banner until the next save. Before that save rewrites the file, the original bytes are
copied aside, and the page lists every preserved copy, including copies left by earlier
runs. The same rule applies to an invalid `process.json`, which reports
`process.backupFailed` if the copy cannot be written; the global process editor lists
every preserved process copy, including ones left by earlier runs. Preserved process
copies are capped at the five newest; older copies are pruned after a successful save,
and a prune failure is logged as `process.pruneFailed` without refusing the save.

Usage retention lives in `config.json` as `usage.retentionDays` and is editable from the
Config page. The default is 90 days; `0` keeps raw usage history forever. Before raw
`usage_events` rows are deleted, a startup/hourly job summarizes them into `usage_daily`
UTC-day rollups, then prunes the raw rows in batches. "All time" therefore includes both
the retained raw window and older daily totals. Once a day is rolled up its estimated
cost is frozen, and raising the window later cannot restore already-pruned raw detail.
Cost reported by the harness always wins; only unreported turns are estimated.

Master activity retention lives in `config.json` as `retention.masterEventsDays`, also
editable from the Config page. The default is 90 days; `0` keeps activity forever. A
startup/hourly job deletes older `master_events` rows in batches. Activity is not rolled
up: the UI reads only the latest events, and scorecard history stays in `cell_summaries`.
Rows that record a created follow-up (`action = 'followup'`) are never pruned, because
they are the deduplication key for repeated `FOLLOW-UP:` titles. Deleting a cell
immediately removes its non-followup activity and its reserved master and summary session
directories; the follow-up markers survive so detached requests keep their dedupe history.

Scorecard retention lives in `config.json` as `retention.cellSummariesDays`, also
editable from the Config page. The default is 90 days; `0` keeps scorecard history
forever. The same startup/hourly job deletes old `cell_summaries` report rows in batches,
but always keeps the newest report per cell so the drawer can still show it under
**All** and the scheduler does not treat a dormant cell as never summarized. Scorecard
history is not rolled up. The Scorecards page filters by generation time, defaults to
the last 72 hours, supports a custom local start/end date and time range, and bounds **All** and
custom ranges by this retention window.

Budget alert retention lives in `config.json` as `retention.budgetAlertsDays`, also
editable from the Config page. The default is 400 days; `0` keeps alert and delivery
history forever. The same startup/hourly job deletes acknowledged `budget_alerts` rows and
`delivered`/`failed`/`skipped` `budget_alert_deliveries` rows in batches. The current UTC
month is always kept, so a delivery row stays available as its own dedupe record and a
current-month acknowledged alert still suppresses the lower-severity alert. Pending and
in-flight deliveries are never pruned. Delivery rows snapshot the alert fields, so deleting
an alert — including retention expiring an acknowledged alert — leaves its delivery history
in place; terminal rows are bounded by the same setting and history is not rolled up.

Notification event retention lives in `config.json` as
`retention.notificationEventsDays`, also editable from the Config page. The default is
400 days; `0` keeps event delivery history forever. The same startup/hourly job deletes
`delivered`, `failed`, and `skipped` `notification_event_deliveries` rows older than the
window in batches; `pending` and `delivering` rows are never pruned. An event delivery
row is the idempotency record for its epoch-anchored coalescing window, so removing a
terminal row older than the window cannot re-send a duplicate.

Spend cap override retention lives in `config.json` as
`retention.spendCapOverridesDays`, also editable from the Config page. The default is
400 days; `0` keeps override history forever. The same startup/hourly job deletes
`spend_cap_overrides` rows by `period_start`: a UTC budget month is kept whole, and a
period is pruned only once its month starts before the month containing the cutoff. With
the default this is exactly the old 400-day budget-evaluation prune. The current month is
never pruned, and an active override can only exist in the current period, so live
snoozes are never removed. `idx_spend_cap_overrides_period` serves the scan; history is
not rolled up.

Request artifact retention lives in `config.json` as `retention.requestArtifactsDays`,
also editable from the Config page. The default is 30 days; `0` keeps request folders and
worktrees forever. A startup/hourly job deletes the whole
`$APS_DATA_DIR/requests/<id>/` workdir (transcripts, session id, generated config, and
scratch `cwd`) and removes leftover `$APS_DATA_DIR/worktrees/<id>` checkouts, but only for
`done` or `dropped` requests older than the window. Non-terminal requests, live turns,
reserved master/summary/setup/KB chats, and non-request folders are never touched. Git
branches are kept; uncommitted work in an expired checkout is discarded, as it already is
on a normal terminal dispose.

`./scripts/smoke.sh` boots the built server on a throwaway database and exercises the
main routes over a real socket.

## Upgrading from Sandbox Harness

`APS_*` is the canonical environment prefix. Every legacy `SBOX_*` variable still works
as a fallback, and `APS_*` wins when both are set. The fallback is per variable: if you set
`APS_HARNESS` while an old `SBOX_HARNESS_BIN` is still exported, the old binary path wins
for `HARNESS_BIN`; set `APS_HARNESS_BIN` (or unset the legacy value) when switching
harnesses. Filesystem defaults are also backward-compatible: if only `~/.sandbox-harness`,
`$XDG_CONFIG_HOME/sandbox-harness`, `$XDG_STATE_HOME/sandbox-harness`, or
`<cwd>/sandbox-harness.sqlite` exists, the brain keeps using it. New installs get the
`agent-process-segments` names.

A brain started with any `SBOX_*` variable still set logs one warning naming those
variables (names only, never values). Rename them to `APS_*` to clear it;
`npm run migrate:paths` moves only the filesystem defaults, not the variable names.

A blank path value such as `APS_DB=` or `XDG_CONFIG_HOME=` is ignored rather than used:
APS/SBOX path overrides fall back to a non-blank `SBOX_*` alias, XDG bases fall back to
the home defaults, and then the built-in default or legacy location is used; startup
names the variable in a warning. Values are not trimmed or expanded, so `APS_DB=:memory:`
and paths with spaces keep working.

The migration refuses to run while `agent-process-segments.service` or the legacy
`sandbox-harness.service` is active (user or system scope), while a visible process
still has the legacy data, config, state, or SQLite paths open, while a brain
answers its health endpoint, or while an opt-in brain lock is fresh. On Linux it checks
`/proc` for open file descriptors and cwds, so a foreground/dev brain or a custom unit
name is caught when the process is visible. It also requests
`http://127.0.0.1:<APS_PORT|SBOX_PORT|7391>/health`; pass
`--brain-url` to probe a container, tunnel, or another host instead. For a brain whose
HTTP port is not reachable at all, start it with `APS_BRAIN_LOCK=1` (a systemd drop-in
with `Environment=APS_BRAIN_LOCK=1`): it writes `<data-dir>/brain.lock` and refreshes it
every 10 s, and the migration treats a lock younger than 60 s as live. The brain must be
upgraded and restarted with the variable, and its data directory must be on storage
shared with the machine running the migration; `--brain-lock FILE` checks a different
heartbeat path. Stop the brain or process first; `--allow-running` bypasses all four
guards and can corrupt an open SQLite database. A brain that did not opt in, a shared
database whose data directory is not shared, a non-HTTP or non-file holder, or a process
hidden by permissions is still not detected.

To move an existing install to the new names:

1. If the brain runs in a container or on another host, so this machine's `/health`
   probe cannot reach it, set `APS_BRAIN_LOCK=1` in that brain's environment, restart
   it, and confirm `<data-dir>/brain.lock` is fresh. Its data directory must be shared
   with this machine.
2. Stop the old unit: `systemctl --user stop sandbox-harness`.
3. Preview then run the move: `npm run migrate:paths -- --dry-run` and
   `npm run migrate:paths`. The script moves the data, config, and state directories and
   the SQLite file together, including `-wal`/`-shm`; it never overwrites an existing
   destination and is safe to re-run.
4. Install the new units: copy `deploy/agent-process-segments.service` and
   `deploy/agent-process-segments-terminal.service` into `~/.config/systemd/user/`, then
   `systemctl --user daemon-reload` and
   `systemctl --user enable --now agent-process-segments-terminal agent-process-segments`.

Worktree branches created before the rebrand are named `sbox/<id>`. They stay valid
until the request finishes. The brain retires them automatically when a request reaches
`done`/`dropped` (after removing its worktree), and its startup/hourly sweep catches
terminal rows left by an older build, so an upgrade needs no operator run. The sweep
renames a lone `sbox/<id>` to `aps/<id>`, deletes the legacy ref when it is already
contained in `aps/<id>`, and repairs a stored branch whose legacy ref is gone. It never
touches a branch for a request that is not `done`/`dropped`, a branch checked out in any
worktree, or a diverged `sbox`/`aps` pair (those are logged for manual review). Orphan
`sbox/*` refs with no request row are reported but kept by default; the CLI can prune
them on request.

The same rules are available as a manual dry run or recovery command:

```bash
npm run build                       # the command runs from dist
npm run migrate:branches -- --dry-run
npm run migrate:branches -- --apply
# optional: also retire orphan refs that have no request row
npm run migrate:branches -- --prune-orphans --dry-run
npm run migrate:branches -- --apply --prune-orphans
```

The command renames a lone `sbox/<id>` to `aps/<id>`, deletes the legacy ref when it is
already contained in `aps/<id>`, and repairs a stored branch whose legacy ref is gone.
It never touches a branch for a request that is not `done`/`dropped`, a branch checked
out in any worktree, or a diverged `sbox`/`aps` pair (those are reported for manual
review). Orphan `sbox/*` refs with no request row are reported but kept by default; add
`--prune-orphans` to retire them. With `--apply`, the orphan tip is first archived as
`refs/sbox-pruned/<suffix>-<sha>`, then the branch is deleted, so no commits are lost.
Checked-out orphans are skipped, and a ref is orphaned only when its id has no request
row at all. The command opens the live database without migrating or reconciling it.
A dry run opens it read-only at the SQLite level, does not recover or checkpoint the WAL,
and skips the owner-only mode repair, so an operator with read access can inspect a
database they do not own. `--apply` opens it read-write, tightens the database and
sidecars to `0600`, and is the only path that writes the branch rows. List backups with
`git for-each-ref refs/sbox-pruned/` and restore one with
`git branch <name> <ref>`. Pass `--repo DIR` to limit the run and `--db FILE` to point
at a non-default database.

### Retaining and retiring canonical branches

A request's canonical `aps/<id>` branch, and any other retained `origin` head triaged
after its request reached `done`/`dropped` (or was confirmed ownerless), is never archived
or deleted automatically. `migrate:branches` and the startup/hourly sweeper handle only
legacy `sbox/*` refs as described above. Cleanup of a content-triaged canonical head is
manual, remote-only, and requires a separate reviewed execution request naming each exact
branch and reviewed full 40-character SHA, its terminal owner state, content-triage class
and evidence, requested action, and reviewer approval before mutation. Local refs,
worktrees, and `requests.branch` rows are left untouched.

- **`merged-content`:** delete without an archive only after fresh evidence at the exact
  reviewed SHA proves the branch's changes are represented on current `origin/main`
  (ancestor, all `git cherry` entries `-`, patch-id/tree match, or a named main commit).
  If the head moved or the proof no longer holds, re-triage instead of deleting.
- **`superseded/dropped`:** archive before deleting. Create a lightweight tag on `origin`
  named `refs/tags/archive/<original-branch>/<full-40-char-sha>` at the exact reviewed
  commit, then verify from a fresh fetch or remote lookup that the tag and unchanged
  branch both resolve to that SHA before deleting the branch. Reuse an existing tag only
  when it points at the same SHA; abort on a different SHA and never force-push or
  overwrite. Archive tags are kept indefinitely by default; removing one needs a separate
  reviewed request.
- **`unique work`:** leave the branch untouched. An accountable owner must land the work
  on `main` or explicitly abandon it and send the case back for review. It becomes
  `merged-content` only with live proof, or `superseded/dropped` only after reviewed
  abandonment.
- **`unknown` or unresolved:** leave the branch untouched and record the blocker. Never
  target the default or a protected branch, a branch checked out in a worktree, or a
  branch whose owner is not terminal.

Delete only the exact remote ref (for example
`git push origin --delete refs/heads/<original-branch>`) — never a wildcard, prefix match,
`--prune`, or force-push. Stop the affected branch on a SHA mismatch, protected-branch
refusal, or partial failure. After deletion, confirm the branch is absent and any required
archive tag still resolves to the reviewed SHA, then record the commands and results in
the execution request. Restore an archived branch only when that name is absent:

```bash
git branch <original-branch> refs/tags/archive/<original-branch>/<full-40-char-sha>
```

Never force-overwrite an existing local branch with the restore command. This policy adds
no cleanup executor; the automatic branch behavior remains the legacy `sbox/*` path above.

Request workdirs created before the owner-only change keep their old modes until they
are written again. After upgrading and restarting, preview and apply the one-time repair:

```bash
npm run build
npm run repair:permissions              # preview
npm run repair:permissions -- --apply   # tighten old request workdirs
npm run repair:upgrades                 # preview old upgrade evidence and root
npm run repair:upgrades -- --apply      # tighten old upgrade run dirs/snapshots and root
npm run repair:runs                     # preview old cutover evidence and root
npm run repair:runs -- --apply          # tighten old cutover run dirs and root
```

The command only tightens the known `requests/` artifacts (`requests/`, each session
dir, `cwd/`, `opencode/`, `session.json`, `transcript.json`, `mcp-config.json`, and
`opencode/opencode.json`). It never rewrites transcripts, never recurses into `cwd/`
checkouts, and is safe while the brain runs. A symlinked `requests/` root is refused
(exit 1) rather than followed, so a chmod never reaches an unrelated target; to repair a
relocated tree, point `--data-dir` at the real parent so `requests/` is a real directory.
All three commands below share one implementation and the same dry-run/`--apply`
contract; they differ only in the tree they scan and in the root rule.

Upgrade run directories and snapshots from an older version are repaired the same way:
`npm run repair:upgrades` previews and `npm run repair:upgrades -- --apply` sets the
shared `~/.aps-cutover` root, `~/.aps-cutover/upgrades`, and each run directory to
`0700`, and each `db-backup.sqlite` to `0600`. It never follows a symlinked `upgrades/`,
deletes anything, opens the database, chmods the `latest` symlink, or touches cutover
runs. Both deploy scripts warn at launch when an existing shared root is not `0700`,
naming the matching repair command, but never change the mode themselves.

Cutover evidence is repaired separately: `npm run repair:runs` previews and
`npm run repair:runs -- --apply` sets the shared `~/.aps-cutover` root,
`~/.aps-cutover/runs`, and each direct run directory to `0700`. It never follows a
symlinked `runs/`, deletes anything, descends into `dist/` or `backup/`, reads or
changes run contents, or touches `~/.aps-cutover/upgrades` or the `latest` symlink. New
installs already create the root `0700`; either repair command also tightens an older
root. A deploy run warns when an existing root is not `0700` and never changes it; a
symlinked root is reported, not followed. For `repair:upgrades` and `repair:runs`, a
symlinked root is skipped, while its `runs/` or `upgrades/` tree is still scanned through
the link, so tighten the target yourself.

Do not install the new unit before migrating: it sets explicit `APS_*` paths, so the
brain would open empty new locations. Existing worktrees move with the data directory; if
git reports them at the old path, run `git worktree repair` in the target repo or remove
and recreate them.

Rollback is manual: an older binary reads only `SBOX_*`, so a rollback unit or drop-in
must point `SBOX_DB`, `SBOX_DATA_DIR`, `SBOX_CONFIG`, and the other path variables at the
migrated locations.

On a running host, especially one whose brain is orchestrating its own cutover, use
`npm run cutover:vps -- --dry-run` and then `--detach` instead of the manual sequence.
The script drains active turns, moves the clone and paths, repairs worktrees, installs the
renamed units, reconciles the terminal daemon unit on the default layout without
restarting an active daemon, verifies the new unit, and rolls back in place on failure.
See [`deploy/vps.md`](deploy/vps.md#cutting-over-a-live-self-hosted-brain).

Each cutover leaves evidence and a rollback backup under `~/.aps-cutover/runs/`. A real
cutover prunes older runs before it starts and after it finishes; it keeps the newest 10
runs and anything modified in the last 30 days by default, plus the current run, the
`latest` target, and the newest successful rollback point. Pass `--no-prune` to opt out.
Run directories and the shared root left by an older version are tightened with
`npm run repair:runs` (dry run first); until then, each deploy warns when the root is
still permissive. You can still prune by hand with
`npm run prune:cutover -- --dry-run` and then `npm run prune:cutover`; see
[`deploy/vps.md`](deploy/vps.md#prune-cutover-run-directories-and-backups).

Once the host is on the Agent Process Segments names, upgrade it with
`npm run upgrade:vps -- --dry-run` and then `--detach` instead of the manual pull/build.
The script drains active turns, snapshots the database and `dist`, installs dependencies
when the lockfile moved, rebuilds, reconciles the terminal daemon unit and its managed
path drop-in without restarting an active daemon, restarts, verifies the new build, and
restores the previous commit and build in place when anything fails. See
[`deploy/vps.md`](deploy/vps.md#upgrade-a-live-self-hosted-brain).

Each upgrade leaves evidence under `~/.aps-cutover/upgrades/` and prunes older runs
automatically after every terminal state. You can also prune by hand with
`npm run prune:upgrades -- --dry-run` and then `npm run prune:upgrades`; it keeps the
newest 10 runs, anything modified in the last 30 days, `upgrades/latest`, the newest
successful run, and incomplete runs for a 7-day grace window. Pass `--keep-runs 5` to
match the automatic pass. Deleting a run also deletes its database snapshot and previous
build trees, so preview first. See
[`deploy/vps.md`](deploy/vps.md#prune-upgrade-run-directories).

## Spend budgets

The Config page edits an **overall monthly budget** and warning percentage; each cell has
an optional monthly budget in its editor. Budgets use the UTC calendar month. Alerts use
harness-reported `cost_usd`; unpriced turns are shown as unknown or a lower bound, never as
zero. Crossing the warning percentage or the budget creates a durable alert shown in a
dismissible banner; acknowledging it silences that alert for the month.

Each scope can also opt into **pause on exceeded**. A hard cap counts reported plus
estimated cost, pauses new work at the cap, and stops the turns already running in that
scope. Overall pauses every new agent turn and stops every live one; a cell pause affects
only that cell's request, master, and summary work. Raise or clear the budget, turn the
option off, or wait for the UTC month to roll over to resume. Acknowledging an alert does
not override a pause.

The cap can additionally opt into **strict unknown cost**. Strict mode pauses the scope
while any turn in the current UTC month has neither a reported nor an estimated cost, even
when the known lower bound is below the budget. Add a matching effective-dated price,
clear the budget, turn strict mode off, or wait for the next month to resume; raising the
budget only helps a reached cap. A turn with no reported model cannot be priced after the
fact. A ledger read failure still fails open. The same cap spend and pause state are shown
on the Config and Usage pages and in the app banner, with a distinct unknown-cost reason.

A stopped turn is not lost: its partial transcript is saved, the transcript records why it
stopped, and the harness session stays on disk, so sending again after the pause clears
continues from the same session. Nothing is replayed automatically. Spend is recorded when
a turn completes, so one long turn can still overshoot the cap before the next crossing is
observed. The Usage card and banner share one budget poll; the card keeps its last good
status when a refresh fails and offers Retry when budget status cannot be loaded. A
snooze, an end-override, a budget save on the Config page, a cell budget/pause save in
the cell editor, or deleting a cell refreshes that shared poll immediately, so the banner
and the status rows agree without waiting for the next tick.

A paused scope can also be **snoozed** for 15 minutes up to the rest of the UTC month. An
overall snooze admits every new turn; a cell snooze admits only that cell. Snoozing never
raises the budget or clears an alert: the banner and status rows keep showing the cap and
the override expiry until it is ended early or expires, when the pause resumes. Granting a
snooze does not stop or resume anything: turns already stopped stay stopped, and a live
turn keeps running while the override is active, so spend can overshoot during the window.
Ending a snooze immediately re-pauses the scope and stops its live turns; an expiry is
enforced by the next budget check (within 60 seconds). When the **Spend cap overrides**
event route is enabled, a grant or extension while the cap still blocks work and an
expiry that leaves the scope blocked again are delivered to the configured webhook/email
channels. A revoke is not notified, and an expiry is observed by the next budget check
(up to 60 seconds later). A notification never raises a budget, clears an alert, or
changes pause state.

The Config page's **Spend cap override history** card is a read-only record of retained
snoozes across UTC months. It shows the scope, state (`active`, `revoked`, or `expired`),
budget period, grant time, any later-expiry extensions, final expiry, revocation time, and
the optional note, with scope/state filters and pagination. It is an audit view: it does
not raise a budget, clear an alert, change pause state, or resume a stopped turn. History
follows the Config page's **Spend cap override retention** window (default 400 days;
`0` keeps it forever), pruned by whole UTC budget month so the current month is always
kept; an active row means its window is still open, not that the scope is currently
paused or still configured as a hard cap. There is no operator identity or per-event
audit; the optional note is the only context recorded.

## Alert delivery

The Config page's **Alert delivery** card sends each unacknowledged current-month alert
once to an opt-in HTTPS webhook. Formats are `json` (the full event, signed with
HMAC-SHA256), `slack` (`{ "text": … }`), and `discord` (`{ "content": … }`). Delivery is
durable: `budget_alert_deliveries` stores one row per alert and destination, retries
transient failures at 60 s, 5 min, 30 min, and 2 h up to five attempts, honors
`Retry-After`, and never blocks budgets, turns, or the in-app banner. Acknowledging an
alert, changing the budget or threshold, or changing the destination skips pending
deliveries. When a signing secret is set, every webhook request carries the timestamped
`X-APS-Signature-V2: t=<ms>,v2=<hex>` over the exact raw body plus that timestamp; the
signature covers the body for every format, and the embedded `t` is the only send-time
timestamp. The legacy body-only `X-APS-Signature` and unsigned `X-APS-Timestamp` headers
are no longer sent. Slack and Discord receivers ignore signature headers. See
[Verify webhook signatures](docs/08-user-workflows.md#verify-webhook-signatures) for a
runnable V2 receiver, the freshness window, the constant-time check, and the
response/retry and replay rules. The [Webhook payloads](docs/14-webhook-payloads.md)
reference lists every JSON field, discriminator, and dedupe id for budget alerts and
event notifications.

The **Slack alerts** and **Discord alerts** cards add authenticated bot delivery. Paste a
bot token, add one or more channel IDs, choose a default destination, and optionally route
specific cells to specific channels. Overall alerts go to the default; a cell with a route
uses it and otherwise falls back to the default. The bot must already be invited to the
channel (Slack needs `chat:write`; Discord needs View Channel and Send Messages). Chat
messages include the alert sentence, threshold, UTC month, unpriced-turn count, and a
Usage link when `APS_BRAIN_URL` is a non-loopback URL. Slack and Discord tokens are
redacted from the API and never logged.

The independent **Email delivery** card adds SMTP as a channel. Set a host, port, optional
username and password, `From` address, and up to ten recipients. Port 465 uses implicit
TLS; other ports require STARTTLS for any non-loopback host. Webhook, email, and chat rows
share the same outbox and retry schedule but dedupe per destination, so disabling or
re-pointing one channel never cancels the others. A saved password or bot token is
redacted from the API and only cleared when the operator asks.

The independent **Event notifications** card can send four operational event kinds to the
same webhook and email channels: **failed request turns** (a harness error result, non-zero
agent exit, or timeout), **master errors** (a failed master turn or scheduler cycle),
**scorecard failures** (a failed summary generation), and **spend cap overrides** (a grant
or extension while the cap still blocks work, or an expiry that leaves it blocked again).
Each event kind has its own webhook and email checkboxes; the channel must also be enabled
above. Event bodies carry ids, the request title/state or cell, and a classification only,
never a prompt, transcript, diff, stderr block, or raw error text. A cap-stopped scorecard
is a pause, not a failure. Repeat failures with the same signature are coalesced inside a
configurable window (default 60 minutes, one UTC hour; allowed 1–1440) per channel.
Optional **cell routes** limit an event kind/channel to specific cells; with no route the
channel follows the all-cells default. An overall spend-cap override has no cell, so routes
do not filter it. Narrowing a route skips pending rows for excluded cells, and enabling a
route or widening the window never backfills old events. Override events dedupe by
override, change, and expiry rather than the failure window. Event deliveries use the same
durable retry, signing, timeout, and destination-rotation rules as budget alerts.

`GET /api/notifications/status` shows per-channel and per-destination queue, failure, and
last-delivery state, plus aggregate and per-kind event counts.
`POST /api/notifications/{webhook,email,slack,discord}/test` sends a
synthetic test event without writing alert or delivery rows; chat tests accept an optional
`channelId` and otherwise use the default destination.

The **Delivery history** card lists recent webhook, email, and chat attempts for budget
alerts and operational events newest first, with channel, type, subject, status, attempts,
next attempt, and a sanitized error. Filter by type, channel, or status; each page holds
ten rows. Types are budget alerts, failed turns, master errors, scorecard failures, and
spend cap overrides. Budget rows keep the alert scope/threshold/spend snapshot; event rows show only
the safe event title/text, source/reason, ids, cell name, and occurrence time, never the
raw payload. **Resend** is offered only for `failed` or `skipped` rows. Budget rows
require an unacknowledged alert in the current UTC month and a channel/destination that
are still enabled and configured; event rows require their kind/channel route plus the
channel to be enabled and configured, otherwise resend returns `409 event_disabled`. A
resend reuses the outbox row,
re-stamps it to the current destination and format, resets the attempt count, and queues
it for the next flush; delivered rows are immutable. History is read-only. Budget rows
are pruned under `retention.budgetAlertsDays` (default 400 days; the current UTC month is
always kept and pending or in-flight rows are never pruned); event rows follow
`retention.notificationEventsDays` (default 400 days; `0` keeps them forever, and pending
or in-flight rows are never pruned). A budget row remains after its alert is deleted (clearing a
budget, changing its threshold, deleting a cell, or retention expiring an acknowledged
alert); it becomes history-only and cannot be resent. `GET /api/notifications/deliveries`
filters by `source` (`budget|event`) or `kind` (`turn.failed|master.error|summary.failed|spend.override`) and
`POST /api/notifications/deliveries/:id/resend` backs the card for both outboxes.
Fan-out to several destinations per scope and interactive acknowledgement remain separate
backlog items.

## Docs

The in-app Help pages are the subset listed in `src/server/src/docs/manifest.ts`; the
internal-only notes below stay out of Help.

- `docs/01-system-spec.md` the governing contract
- `docs/02-status.md` built versus not built, route list, deviations
- `docs/03-decisions.md` why this rebuild chose what it chose
- `docs/04-design-liberties.md` autonomous choices to review
- `docs/05-plan.md` current feature plan and task list
- `docs/06-refactor-audit.md` duplication/bug audit and deferred cleanup
- `docs/07-process-segments.md` process.json contract and automation rules
- `docs/08-user-workflows.md` end-to-end operator workflows
- `docs/09-backlog.md` scoped follow-ups (chat fan-out, webhook/email routing, interactive
  ack, hard-cap refinements, pricing maintenance)
- `docs/10-error-log.md` error-only NDJSON log: path, format, rotation, sites
- `docs/11-skills.md` chat slash-command and skill discovery
- `docs/12-terminals.md` daemon-owned PTY sessions, request harness terminals, lease, reattach, restart survival, and close
- `docs/13-cell-wizard.md` cell creation chat and policy setup
- `docs/14-webhook-payloads.md` receiver-facing webhook bodies, discriminators, and ids
- `docs/15-security-model.md` the delegated-authentication decision, the exact Host
  allowlist, the same-origin guard, and the threat model
- `deploy/vps.md` VPS, systemd, and Tailscale runbook
- `AGENTS.md` handoff: environment traps, invariants, extension recipes, next units

## Layout

```text
src/server/src
  app.ts              entry: open db, build repos + engine, listen
  config.ts           every path and port, env-overridable
  db.ts               schema, idempotent column migrations, boot reconcile
  domain/request.ts   states, transition table, entities, transcript types
  domain/sessions.ts  reserved KB/master session ids, per-cell master sessions
  domain/budget.ts    pure budget contract: settings, UTC month, status, alert types
  requests/           RequestRepository: CRUD, edit, guarded transitions
  cells/              CellRepository + in-memory cell wizard drafts; per-cell policy,
                      interval, concurrency cap, model/effort defaults, auto-compaction
                      threshold, turn-timeout override, and budget
  usage/              ledger queries, budget status/alerts, and durable webhook/email/chat delivery
  kb/                 KbRepository: one entry per request, ranked literal search
  http/server.ts      Fastify routes, zod validation, NDJSON streaming, SPA vend
  clarify/engine.ts   one persistent agent session per request, buffered live turns
  clarify/harness.ts  harness seam: session prep, spawn, parser, model probe
  clarify/harnesses/claude.ts    claude CLI, merged MCP config, allowlist
  clarify/harnesses/opencode.ts  opencode CLI, JSONC user config merge, per-turn runs, session resume
  clarify/harnesses/plugin-assets.ts  plugin skills/commands -> OpenCode config
  clarify/stream.ts   pure claude stream-json parser (no process, no disk)
  clarify/transport.ts  the AgentProcess interface harnesses implement
  clarify/prompts.ts  seed, dispatch, finalize, and KB briefs
  clarify/worktree.ts per-request git worktree on branch aps/<id> (legacy sbox/<id> reused)
  clarify/models.ts   model catalog with a cached probe and harness fallback
  maintenance/legacy-branches.ts  safe sbox -> aps decisions shared by dispose, sweep, CLI
  maintenance/legacy-branch-sweeper.ts  startup/hourly cleanup for leftover terminal refs
  settings.ts         XDG scheduler settings, zod validation, atomic write
  docs/assets.ts      screenshot MIME types shared with the docs link gate
  docs/manifest.ts    explicit Help page list (slug, title, group, repo source)
  docs/service.ts     manifest reads, Markdown reads, screenshot assets
  process/            six segment definitions (incl. Merge), defaults, store, follow-up parser
  master/events.ts    master event log (start, prod, advance, followup, cycle, skip)
  master/service.ts   one master bucket: segments, follow-ups, advancement, cell chat
  master/scheduler.ts per-cell timers, per-cell manual run, one dispatch cycle per cell
  summary/            per-cell scorecard policy, deterministic stats, read-only generation,
                      polling scheduler, persisted report history
  mcp/server.ts       stdio `aps` MCP server exposing bundled board/KB/draft tools, proxied to the API
  mcp/identity.ts     shared MCP server key, handshake version, tool prefix,
                      and allow-list helper
  skills/catalog.ts   OpenCode/Claude skill discovery, global + project + request repo
  usage/types.ts      pure usage contract shared with the SPA
  usage/repository.ts usage_events writes plus merged raw/daily queries
  usage/sql.ts        shared price/estimate SQL and raw+daily query source
  usage/rollups.ts    UTC-day rollup writer and watermark
  usage/retention.ts  chunked rollup-then-prune job
  pricing/types.ts    pure effective-dated price contract and estimate helper
  pricing/repository.ts model_pricing list/create/remove plus effective lookup
  logging/errors.ts   structured error-only NDJSON log with size rotation
  terminal/service.ts terminal backend selection (daemon or in-process)
  terminal/store.ts   PTY sessions, bounded scrollback, attach/detach, dead eviction
  terminal/daemon.ts  detached Unix-socket daemon that owns the PTYs
  terminal/client.ts  brain-side daemon client and 503/unavailable state
  plugins/manager.ts  install, strip hooks/mcp, list, remove, slash-command discovery
src/web
  vite.config.ts      dev server, proxying /api and /ws to the brain
  src/main.tsx        mounts the app and turns on the dark class
  src/App.tsx         shell: nav, cell bar, board, usage page, detail drawer, Help route
  src/HelpPanel.tsx   full-height docs overlay: nav rail, markdown, on-this-page
  src/docs.ts         help slugs, relative link/image rewriting, heading anchors
  src/Board.tsx       six columns, drag cards to any lane, Left/Right lane reorder, agent badges
  src/UsagePage.tsx   overall/cell usage dashboard, reported/estimated cost chart
  src/ScorecardsPage.tsx persisted scorecard history: grouped per cell, flat cross-cell, or latest per cell
  src/Scorecard.tsx   shared markdown renderer for one report
  src/usageFormat.ts  token/cost formatters with exact/≈/≥ cost distinction
  src/RequestDetail.tsx  edit fields, guarded transitions, kickoff streams, usage, digest
  src/ClarifyChat.tsx    per-request chat, reattach on mount
  src/Thread.tsx      assistant-ui primitives, markdown, tool cards
  src/runtime.ts      useExternalStoreRuntime over React-owned messages
  src/Composer.tsx    custom input with slash-command autocomplete
  src/ConfigPage.tsx  scheduler, budgets, webhook/email/chat delivery, process editor, pricing, policy
  src/BudgetBanner.tsx dismissible warning/exceeded spend alerts
  src/ProcessEditor.tsx structured per-segment controls
  src/CellModal.tsx   cell creation/edit flow with a process snapshot and budget
  src/MasterDetail.tsx first-class master drawer: status, prompts, activity, chat
  src/TerminalPanel.tsx desktop-only maximizable xterm/PTY drawer
  src/ui.tsx          hand-rolled shadcn-style kit
.github
  workflows/ci.yml         published CI workflow (runs on main pushes and PRs)
deploy
  agent-process-segments.service  systemd user unit for the brain
  agent-process-segments-terminal.service  detached PTY daemon unit
  vps.md                   install, tunnel, update, and restart runbook
  ci-workflow.yml          CI workflow source template (copied to .github/workflows/ci.yml)
  screenshot-smoke-workflow.yml  clean-host screenshot smoke source (publish to .github/workflows/screenshot-smoke.yml)
```

## API

All JSON except the NDJSON streams. See `docs/02-status.md` for the route list and
what is not built yet.

## Tests

Both suites cap Vitest at 4 workers by default so a high-core, memory-constrained
host does not oversubscribe and fail with spawn/git/exec errors. Set
`APS_TEST_MAX_WORKERS=<positive integer>` to change the count, or
`APS_TEST_MAX_WORKERS=0`/`off` to leave Vitest's own default in place. The manual
stress runners forward `APS_TEST_MAX_WORKERS` (validated before the suite starts) to
the suite child, so `APS_TEST_MAX_WORKERS=8 npm run test:server-stress -- --runs 1`
widens the server cap and the same variable reaches `npm run test:web-stress`; every
other inherited `APS_*` name stays scrubbed. Unset or empty keeps the capped default,
and `0`/`off` restores Vitest's own default there too.

`npm test` runs 2211 vitest cases: 1423 server cases across 72 files (state machine,
migrations including the index ordering fix on a legacy database, repositories, both
stream parsers, usage event capture and aggregation, effective-dated pricing and
estimation, usage rollups and activity retention, scorecard retention, cell-delete
activity and session cleanup, request-artifact and worktree retention, cutover run
retention, engine turns over a fake harness, worktree isolation against a real git repo,
the MCP tool surface, harness config/MCP/plugin mapping, model probing, the plugin
manager against real git clones, process definitions/store/follow-ups, per-cell
policies/tickers/limits/auto-compaction, the generic master pipeline, segment caps and
merge, turn watchdogs/stderr, scorecard stats/generation/scheduling and the latest-per-cell
all-cells feed, budget
status/alerts/hard caps and in-flight cap stops including strict unknown cost,
time-boxed overrides and their read-only history, webhook/email/Slack/Discord delivery
dedupe/retry/signing with an
injected sender, delivery history and resend, docs manifest/traversal/HTTP, error-log
format/rotation, skill discovery, terminal session lifecycle, and the HTTP API over a
real socket) and 788 web cases across 50 files (shared contract re-exports, NDJSON
client, chat folding, the cross-tab and crash-safe chat sends, slash/skill
resolution, request-form mapping, docs helpers and Help overlay, documentation links,
Help anchors, manifest-aware served-page links, served image/non-Markdown targets,
and SPA Help targets, the source link, board,
create modal, composer, cell bar, cell creation, config/process and pricing editor,
budget and alert-delivery cards including chat bot routing, delivery history, and
spend-cap overrides, budget banner, master detail and scorecard, the usage page and
formatters, the scorecards page, knowledge base search ordering, and the app shell with
the drawer and chat mounted under jsdom).

`npm run test:umask` is an optional targeted runner that re-runs the fixture and four
permission-repair suites under `umask 0077` (`scripts/test-repair-umask.mjs`); it is not
part of `npm test` and skips on Windows, where those mode assertions do not run.

Those totals are collected Vitest cases, so skipped cases still count toward them.
When a case or test file is added or removed, refresh all five numbers with
`npm run check:test-counts -- --update`. It first applies the test-file counts from disk
to all three docs, so adding or removing a file does not trip the `doc-counts.test.ts`
guard before the refresh can start; then it runs both suites with Vitest's JSON reporter
and rewrites this file, `AGENTS.md`, `docs/02-status.md`, and the `npm test` comment.
`npm run check:test-counts` re-runs the same comparison in CI, and
`src/server/test/doc-counts.test.ts` keeps the three files agreeing and the file counts
matching disk during `npm test`.

Do not derive the totals from `vitest list --json`: it lists each `it.each` block once
rather than once per case and cannot see tests generated in a loop, so it under-reports
both suites. Neither kind of case appears in that list, which is why the case count is
checked by a real run.

The root `npm test` script re-runs the full server suite under `umask 077`
(`test:server-umask`), so a fixture that inherits permissive creation defaults fails on
every host instead of only on a hardened one. `scripts/test-umask-gate.test.mjs` guards
that wiring, and `src/server/test/ci-workflow.test.ts` guards that CI still invokes
`npm test`.

Server tests are also guarded against wall-clock sleeps: the `no-restricted-syntax`
override in `eslint.config.mjs` rejects `setTimeout`, `setInterval`, and
`node:timers/promises` in `src/server/test`. The three bounded fail-fast guards carry
reviewed `eslint-disable-next-line no-restricted-syntax -- <reason>` exemptions, and
`src/server/test/lint-gate.test.ts` checks that no other exception appears.

Process-spawning server tests also carry an explicit per-test timeout: every test in
`cutover.test.ts`, `upgrade.test.ts`, `http.test.ts`, and `dev-preflight.test.ts`, plus
any test that calls `makeApp`, `runProcess`, a child-process or `node-pty` spawn API, or
a local wrapper that reaches one — including imported/re-exported functions, class
constructors or methods on constructed instances, and helper aliases — must pass a third
argument such as `30_000` or `TEST_TIMEOUT`. `src/server/test/test-timeout-guard.test.ts`
rejects a missing bound and names the file and test. It resolves same-file
test-registration aliases such as `const posixIt = it.skipIf(...)` and follows local
`src/server` imports/re-exports and class wrappers transitively. It also treats a direct
local `util.promisify(<spawn API>)` binding as spawning. Arbitrary higher-order passing
(such as callbacks, or promisifying through a computed/aliased expression), reflection,
dynamic dispatch, computed method names, object-literal methods, third-party module
internals, imported/modifier test aliases, and assignments after declaration remain out
of reach. The rest of the suite keeps Vitest's 5 s default.

Permission assertions use `modeOf()` from `src/server/test/tmp.ts`; `src/server/test/tmp.test.ts`
rejects local copies of that helper and inline `mode & 0o777` masks.

PID liveness waits use `expectProcessGone()` from `src/server/test/process-gone.ts`;
it requires a positive integer PID and treats only `ESRCH` as proof the process is gone.
`src/server/test/process-gone.test.ts` rejects inline `process.kill(pid, 0)` polls and
local copies.

`npm test` also runs `npm run test:e2e-env`, a `node:test` guard auto-discovered from
`scripts/**/*.test.mjs` for the proof scripts: the environments they hand to their
children, the missing-Puppeteer policy, the stale screenshot artifact sweep, the temp-dir
reaper's argument and exact-name matchers, the
screenshot and ui-smoke selector contract (exact test-id matchers, single-owner hooks,
the harness-terminal thread with its pinned phase/view literals and fallback-only
ClarifyChat),
the screenshot environment report and hash/check-mode helpers,
the verified Chrome archive install helper, the two-run screenshot byte-stability driver,
the interrupt cleanup coordinator,
the clean-host screenshot-smoke wiring, the GitHub
credential-scope preflight, the web fake-timer wait scanner, and the offline external-link
classifier; it is not counted in the vitest totals.

`npm run test:web-stress` and `npm run test:server-stress` are the manual parallel-load
proofs for the web and server suites. They share one runner
(`scripts/web-stress.mjs --suite web|server`): three full iterations sequentially while
four busy-loop CPU processes compete (`--runs`, `--hogs`), failing on a failed
iteration, a hog that exits early, a per-iteration `--timeout`, or a missing Vitest JSON
report (Vitest's `verbose` and `json` reporters both run; the report goes to an absolute
path because npm runs the workspace script from its own directory). `--hogs 0` gives a
quiet baseline, `--only` narrows the suite while iterating, `--fail-fast` stops after
the first failure, and `--keep-logs` keeps the per-run `results.json`/`output.log`. The
default log directory is a fresh `aps-web-stress-*` or `aps-server-stress-*` under
`TMPDIR`, so `TMPDIR=/var/tmp npm run test:web-stress` works when `/tmp` is small; an
explicit `--log-dir` is never deleted (an all-pass run removes only its own `run-*`
children). The runner exits 0 only when every iteration passed and every hog stayed
alive (1 on a failed run, 2 on a usage error, 130/143 on interrupt), reaps its hogs and
the npm/Vitest process group on every path including `SIGKILL` (a group-leader
supervisor kills its own group when the runner disappears), and is not part of
`npm test` or CI. The server suite normally reports one root-only case as skipped; zero
failures is the pass condition. `APS_TEST_MAX_WORKERS` set on the stress command is
forwarded to the suite child after validation, so it widens or removes the server
worker cap; all other inherited `APS_*` names remain scrubbed, and unset keeps the
config's capped default.

Server test fixtures live under one `sbox-tests-*` root per test file in the OS temp
directory, and web test fixtures live under one `aps-web-tests-*` root per test file.
For each server test file, `test/setup.ts` points `TMPDIR` at that file's root before
test modules load, so a stray `os.tmpdir()` or `mkdtemp` call lands inside the root and
is removed with it; the inherited `TMPDIR` is restored after the file.
If `TMPDIR` resolves inside the repository checkout, either helper relocates its root
to an external writable fallback or fails with one actionable error naming `TMPDIR`
and the checkout, never creating fixtures inside the repository. Both roots are removed
when the file finishes, including after a failing assertion.
A crashed or killed run can still leave a root behind; run
`node scripts/clean-test-tmp.mjs` to preview stale `sbox-*`/`aps-*` temp dirs older than
an hour, plus the pinned `/tmp/aps-screenshots-demo` screenshot fixture root, which is
matched by exact name only, and add `--apply` to delete them.

`npm run lint` runs ESLint 10 from one flat config (`eslint.config.mjs`) over the
TypeScript sources, `scripts/**/*.mjs`, the root and web config files, and `.opencode`
plugin sources when present, with the `react-hooks` `recommended-latest` preset for the
SPA. It also runs `bash -n` and `shellcheck --severity=warning` over `deploy/*.sh` and
`scripts/*.sh`, `actionlint` over `deploy/ci-workflow.yml`,
`.github/workflows/ci.yml`, and `deploy/screenshot-smoke-workflow.yml`, and the unit gate
over `deploy/agent-process-segments.service`, and fails on any warning, shell syntax
error, workflow error, or unit diagnostic. It runs `markdownlint-cli2` over every tracked
`*.md` (the root docs, `docs/`, `deploy/vps.md`, and `.opencode/skills`) with a
120-column prose cap and tables, fences, and headings exempt from MD013, and a Markdown
finding fails it too. Link and anchor correctness is a test rather than a lint step:
`npm test` (or `npm run check:docs` alone) resolves every local `*.md` link, image, and
`#fragment` against the Help heading ids and fails on a broken one, without fetching
external URLs. It also imports the Help manifest: a served page may link only a manifest
page or a `?help=<slug>` target whose slug and anchor exist in
`src/server/src/docs/manifest.ts`, and a manifest entry must have a unique lowercase
slug, an existing Markdown source, and the slug the SPA derives from that source. Served
images and local non-Markdown links must resolve to a regular `docs/screenshots/**` file
of a supported type whose Help URL is exactly the asset URL for that file; any other
local target must be an absolute URL or inline code.
The SPA's own Help targets are declared in `src/web/src/links.ts`; the same test checks each
slug and anchor against the manifest source and rejects a literal `?help=<slug>` or a
quoted manifest slug anywhere else in the SPA. It also reads `docs/03-decisions.md` and
rejects a repeated `D<n>` heading or a second paragraph-leading `**Context.**`,
`**Decision.**`, or `**Cost.**` paragraph in one entry; fenced code is ignored. External
destinations are a separate
opt-in check: `npm run check:docs:external` probes every unique external HTTP(S)
destination with a bounded `HEAD`/`GET`, reports dead links as `file:line: URL — reason`,
and a completed scan exits non-zero only for 404/410, DNS, timeout, TLS/connection, or
invalid-URL failures. GitHub rate limits and other unverified 4xx/5xx responses print as
`skip` lines and do not fail. It needs network access and is manual/periodic: it is never
part of `npm test`, `npm run lint`, `npm run check:docs`, or CI. The corpus currently has
no extracted external destinations, so a run is a no-op until a doc adds one. The unit
gate runs `systemd-analyze verify`, treats a diagnostic
naming the unit as fatal because `systemd-analyze` exits 0 for unknown keys and invalid
values, asserts the reviewed sandboxing directives, and fails when the offline
`systemd-analyze security` exposure exceeds 4.8. The reviewed set includes
`PrivateDevices=yes` and `ProtectProc=invisible`; deeper candidates are evaluated by
the manual `npm run probe:sandbox` and recorded in D114. The security review needs systemd 250 or
newer; below that the Linux gate fails rather than skipping. The shell checks need
`bash`, which the deploy runbooks already require, plus `shellcheck`
(`apt-get install shellcheck` or `brew install shellcheck`). actionlint is a system tool
too: install it with `brew install actionlint`, your package manager, or the pinned
v1.7.12 release binary CI uses (CI verifies the release SHA-256 before running it);
`systemd-analyze` ships with systemd on Linux. The unit gate skips with a visible line
on non-Linux hosts and fails on Linux when `systemd-analyze` is missing.

`node scripts/mcp-smoke.mjs` is the stronger check: it boots the built brain, spawns
the built MCP server over stdio, proves a tool call persists through the API into
SQLite, and fails if any round trip or persisted value does not match. Its brain env
pins the XDG config/state bases and `OPENCODE_CONFIG_DIR` under the temp dir, so the
skill catalog cannot read host config.

`node scripts/claude-mock-smoke.mjs` verifies the real Claude Code binary against a local
mock Anthropic API: a streamed turn, an MCP tool round-trip, resumed session, and a
probed model catalog. It runs with a hermetic child env and pins the legacy `SBOX_*`
aliases on purpose. It selects its own binary from `--claude-bin <path>` or
`CLAUDE_MOCK_SMOKE_BIN`, then `claude` on `PATH`; inherited `APS_*`/`SBOX_*` settings are
ignored. The chosen file must answer `--version` with "Claude Code": a wrong explicit
choice fails the run, and a wrong `claude` on `PATH` is skipped with the rest of the
binary search. It skips when no qualifying binary is available.

`npm run e2e` boots the built brain on a temp DB with a deterministic mock Claude CLI,
creates a dedicated `E2E` cell, and exercises clarify → dispatch → master prod/review →
follow-up creation → per-cell master chat → concurrency cap → finalize. It never indexes
into the KB; the suite asserts the KB stays empty. It uses no live data and cleans up the
temp directory. The JavaScript proof scripts build their child env with
`scripts/e2e/env.mjs` (`scrubEnv` + `buildPinnedEnv`): host `APS_*`/`SBOX_*` settings and
`ANTHROPIC_*`/`CLAUDE_*`/`OPENAI_*` credentials are dropped, then each script's paths,
port, harness, and mock binary are pinned. The Claude and MCP smokes keep deliberate
`SBOX_*` pins so the legacy aliases stay under test; the MCP smoke also pins
`XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `OPENCODE_CONFIG_DIR` under its temp dir. A
shell that exports harness overrides therefore still exercises the mock.

CI runs the E2E, MCP stdio, and Claude mock smoke steps with hostile overrides exported
(`SBOX_HARNESS_BIN=/bin/false`, `APS_HARNESS=opencode`, `APS_CLAUDE_BIN=/bin/false`,
`APS_BRAIN_URL=http://127.0.0.1:1`, `APS_REQUEST_ID=hostile-request`, and similar), so a
regression that lets the host env through fails the build.
`src/server/test/ci-workflow.test.ts` keeps the E2E and MCP steps' env blocks identical
and fails if the published `.github/workflows/ci.yml` drifts from the template.
Reproduce it locally after building:

```bash
npm run build
env SBOX_HARNESS_BIN=/bin/false APS_HARNESS=opencode APS_TURN_TIMEOUT_MS=1 \
  node scripts/e2e.mjs
env SBOX_HARNESS_BIN=/bin/false APS_HARNESS=opencode APS_BRAIN_URL=http://127.0.0.1:1 \
  APS_REQUEST_ID=hostile-request node scripts/mcp-smoke.mjs
env SBOX_HARNESS_BIN=/bin/false APS_HARNESS=opencode APS_CLAUDE_BIN=/bin/false \
  APS_DB=/tmp/hostile-claude-smoke.sqlite node scripts/claude-mock-smoke.mjs
```

`node scripts/ui-smoke.mjs` is an optional real-browser check. Install Puppeteer first
(`npm install --no-save puppeteer && npx puppeteer browsers install chrome`), point
`UI_BASE` at a running brain, then run it. It creates a request and a cell, opens the
drawer/chat, confirms the drawer resolved the request's harness and loaded at least one
model option, opens Help and Config, verifies that the Help Getting started page renders
its Mermaid diagram as an SVG, removes both artifacts on success, failure, and
interrupt, and fails on page errors. It waits on the six exact board-lane ids
(`scripts/e2e/board-columns.mjs`) and locates other elements through `data-testid` hooks,
accessible `aria-label`s, and Help `data-slug`s rather than visible copy.
`scripts/ui-smoke.test.mjs` fails in the normal test suite when a referenced hook
disappears from the SPA or the Help manifest, and it applies the capture's
exact-id/single-owner contract, so a `column-*` family matcher or a second hook owner
fails without Puppeteer. `UI_MOBILE=1` runs the same flow at
390×844 with the off-canvas menu checks. It fails when Puppeteer is absent; pass
`--allow-missing-puppeteer` to skip it deliberately (the skip prints `SKIPPED` and is
not a pass).

`node scripts/screenshots.mjs` uses the same optional Puppeteer install to rebuild every
committed capture under `docs/screenshots/` — `board.png`, `master.png`, `request.png`,
`usage.png`, `scorecards.png`, `kb.png`, `skills.png`, `config.png`, `cell-wizard.png`,
`terminal.png`, and `help-getting-started.png` — from a staged temp board. Captures are
staged and size-checked before the committed PNGs are replaced, so a late failure or
interrupt cannot leave a partial refresh. The Help capture
is the visual baseline for the three rendered Getting started Mermaid diagrams. It
locates the staged board through `data-testid` hooks and Help `data-slug`s rather than
app copy; the only text it matches is seeded fixture data, the brand identity, and the
terminal backend status line that proves the capture is daemon-backed.
`scripts/screenshots.test.mjs` enforces the hook, slug, README capture-list, staging-path,
and paint-freeze contracts without Puppeteer. It needs a current `npm run build` (it
refuses a missing, corrupt, or mismatched `src/web/dist/.build.json` or
`src/server/dist/.build.json`) and exits non-zero when Puppeteer is absent; pass
`--allow-missing-puppeteer` to skip the capture deliberately (it prints the current
image timestamps). The spawned brain, its terminal daemon, and the capture browser all
get a pinned environment from `scripts/e2e/env.mjs`, so inherited `APS_*`/`SBOX_*`
settings, credentials, `LANG`, and `TZ` cannot change the staged board.
UI text is deterministic because the SPA ships its own fonts: Inter (roman and italic),
JetBrains Mono (regular and bold), and the exact Noto Sans Symbols 2 and Noto Sans Math
subsets are committed under `src/web/public/fonts/` (SIL OFL 1.1, licenses beside the
files), declared with `@font-face` in `src/web/src/styles.css`, and drawn from the app
origin with no CDN and no `local()` source. The symbol faces carry narrow `unicode-range`
values that exclude Basic Latin, so they supply only the captured symbols and never win
normal text layout. `src/web/index.html` preloads the Inter roman and JetBrains Mono
regular faces. Before every shot the capture explicitly loads every declared face of
every bundled family, waits for `document.fonts` to settle, and fails with the observed
state instead of rasterizing the host fallback or the block window
(`scripts/e2e/screenshot-fonts.mjs`); Mermaid diagram labels use the app stack. The mono
stack lives in
`src/web/src/fonts.ts`, disables JetBrains Mono coding ligatures, and both xterm surfaces
remeasure and re-fit after the two mono weights load. The terminal exposes its fitted
`cols`/`rows`; the capture logs them and refuses a terminal narrower than the staged
120-column PTY. `src/web/src/fontAssets.test.ts` guards the assets, licenses,
declarations, preloads, and stacks; `src/web/public` is a web build input, so replacing a
font also invalidates `src/web/dist`.
The run also
visits every captured route before the first shot and probes all visible text owners for
the platform fonts they use, then prints the Chrome build, OS/arch, viewport scale,
locale/timezone, the exact font family union, its launch flags, and the recorded host
details, and reports each staged capture as unchanged, changed, or new against the
committed file. The committed PNGs are a rendering baseline: a different Chrome major or
OS can change bytes even with the clock pinned. Chrome, its archive, and the rendered font
families are pinned in `scripts/e2e/capture-environment.json` (`chrome@159.0.8154.59`,
with the record's archive URL/checksum, the bundled Inter, JetBrains Mono, Noto Sans
Symbols 2, and Noto Sans Math families in `fonts`, and an empty host font package list);
the run refuses to capture or publish when the environment does not match that record,
and names each differing value with the pinned install command, the verified archive
install helper, archive URL/checksum, and host font packages.
Run `node scripts/screenshots.mjs --check-unchanged`
before committing a refresh; it captures and validates without writing and exits non-zero
on any difference. Treat a non-zero result as environment drift, not automatically a bug.
A deliberate environment change uses `--accept-environment-change`, which republishes
every image and rewrites the record in that order; a changed Chrome version, platform, or
architecture also needs `--chrome-archive-revision` and `--chrome-archive-sha256`, and the
README's pinned URL/checksum must be updated. Otherwise recapture every image in one run
and include the printed environment in the change description.

The two-run proof captures twice into throwaway directories and compares the PNG bytes:
`node scripts/screenshot-byte-stability.mjs` fails on the first image that differs between
the runs and never writes the committed images. Each run gets its own `TMPDIR` under the
driver's throwaway root, so a host-temp leak into a visible fixture path fails the proof;
the committed fixture root stays at `/tmp/aps-screenshots-demo`. The clean-host smoke runs
it after the build and before the publishing capture. Pass `--allow-missing-puppeteer`
only to skip a host without the browser; the skip is loud and is not a pass.

`npm run test:e2e-env` guards the pins, the report/check helpers, and the two-run driver.
Interrupting the run with `SIGINT` or `SIGTERM` closes the capture browser, stops the
spawned brain and daemon, removes the temp board and the pinned visible fixture root, and
releases the capture lock. The
`deploy/screenshot-smoke-workflow.yml` source template runs the same capture through
`scripts/screenshot-smoke.sh` on a clean host once published, after the two-run
byte-stability check; see [Screens](#screens).

CI (`.github/workflows/ci.yml`, published byte-for-byte from the
`deploy/ci-workflow.yml` template) runs an `npm audit --omit=dev --audit-level=high`
runtime dependency gate, lint, typecheck, the full test suite, the build, the E2E API
workflow, and the HTTP/MCP smoke scripts on pushes to `main` and on pull requests. It
also re-runs the web suite with `NODE_ENV=production`, exercising the inherited-production
React-resolution path. Edit the template, copy it over the published file, and let
`src/server/test/ci-workflow.test.ts` fail if the two diverge.

The clean-host screenshot smoke is a separate, opt-in workflow sourced from
`deploy/screenshot-smoke-workflow.yml`. Publish it byte-for-byte to
`.github/workflows/screenshot-smoke.yml` with a `workflow`-scoped credential. Once
published, it runs the real capture daily, on manual dispatch, and on a PR labeled
`screenshot-smoke`, using a pinned Puppeteer/Chrome install so the clean-host PTY path is
exercised instead of only source-checked. Before the publishing capture it proves two
independent captures are byte-identical, so drift cannot be masked by rewriting the images.

A push that adds or edits a file under `.github/workflows/` also needs a `workflow`-scoped
credential. Run `npm run check:github-scope` before such a push: exit 0 is the only green
light, exit 1 means a classic token is missing `workflow` or `repo`/`public_repo`, and exit
2 means the credential could not be classified. See `AGENTS.md` invariant 47 for the
remediation instead of working around the rejection with a deploy key. If the scope is
missing, run `npm run grant:github-scope` from an interactive terminal; it wraps
`gh auth refresh` and re-verifies, and outside a TTY it prints the operator command and
exits 1 instead of blocking on the device-flow approval. From a non-interactive shell,
add `--device-code-file <path>` to start the same flow as a detached child: the helper
writes the one-time code and URL to a 0600 JSON file plus a log and exits 3 while
approval is pending, then `npm run check:github-scope` verifies the credential.
