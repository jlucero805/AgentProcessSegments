# Status: phase 1 with the SPA

Rebuilt from the system spec (`f849fed` plus the `db.ts` index-ordering fix). Phase 1
covers everything that runs and can be verified without the `claude` CLI. The SPA is
built and vended by the brain; real-CLI verification is still pending.

## Built

- `db.ts`: schema, WAL, `foreign_keys=ON`, additive column guards, indexes created
  after `cell_id` is added, the stale `working` to `idle` boot reconcile, and owner-only
  `0600` database/WAL/SHM sidecars repaired on every open. Maintenance paths that must
  not migrate or reconcile use `openExistingDb`, which applies the same owner-only
  repair before and after opening by default. `{ readonly: true, harden: false }` is the
  non-mutating dry-run open: no content writes, WAL recovery/checkpoint, or chmod.
  `--apply` opens read-write and keeps hardening. Only `db.ts` may open SQLite directly
  under `src/server/src`.
- Domain: seven states including the optional Merge step, the transition table as data,
  terminal states, agent statuses,
  effort levels, `isIntake`, and the transcript and NDJSON event types.
- `RequestRepository`: create, get, list (intake view, state, cell), edit with
  boolean/array encoding, guarded transitions (`ILLEGAL_TRANSITION`, `NOT_FOUND`),
  run ids, agent status, unchecked, branch.
- `CellRepository`: list, get, create, rename, delete in a transaction that detaches
  requests instead of deleting them, removes summaries and non-followup activity, and
  keeps follow-up markers, plus `master_enabled`, `master_interval_minutes`, and the
  per-cell process snapshot. The delete route then discards the cell’s reserved
  `__master__` and `__summary__` session directories.
- Cell masters: the scheduler keeps one timer per enabled cell (cell interval or the
  global default), and evaluates the configured process segments from right to left so
  finishing work runs before more planning. Requests without a cell have no master and
  stay manual. A cell never dispatches two cycles at once: a tick that lands during an
  active cycle is skipped and retried on the next interval. Each cycle selects at most
  the cell’s spare concurrency, latest segments first and oldest request first inside a
  segment, so it does not read or note the whole board. It starts or
  prods that bounded set concurrently (up to the cell/segment caps), returns without
  waiting for the turns, then settles each completion in the background, recording
  `start`/`prod`/`advance`/`review`/`followup`/`cycle`/`skip` events and advancing on
  exact markers through legal transitions. A segment can also create follow-up requests
  from `FOLLOW-UP:` callouts; those children inherit the source request’s cell, harness
  override, and target repo. The `spawn_request` MCP tool applies the same inheritance,
  except that naming a different cell skips the harness/repo copy. Each cell has its own
  master chat; manual run, status, and event history are cell-scoped. The Config page
  edits the global schedule/template, and the Cell master drawer shows the selected
  cell’s status, prompts, activity, and chat.
  Both Activity lists cap at 20rem and scroll internally; the drawer's master chat stays
  in reach even when activity is busy.
- Process configuration lives in `$XDG_CONFIG_HOME/agent-process-segments/process.json`
  (`APS_PROCESS` override): six ordered segments with purpose, enabled, idle minutes,
  per-cycle cap, per-segment concurrency, prompt, ready marker, advance target, and
  follow-up policy. It is zod-validated and written atomically. Five-segment files are
  upgraded by inserting Merge, and missing `maxConcurrent` fields default to null.
  Missing/invalid files still fall back to the legacy implement-only policy derived
  from `config.json`.
- Per-cell process policies: creating a cell opens a process editor seeded from the
  global default plus a transient **Setup assistant** chat that can read and update the
  draft (segments, prompts, markers, limits). The saved
  policy is stored on the cell (`cells.process_json`) and its master uses it instead of
  the global template. Existing cells without a policy inherit the global default.
  A cell can enable the optional Merge segment, which defaults to one worker
  (`maxConcurrent: 1`) so rebases are serialized.
- Per-cell masters: the scheduler keeps a separate timer per cell (`masterIntervalMinutes`
  or the global interval). Each cell has its own reserved master chat
  (`__master__:<cellId>`); notes and chat do not mix between cells. Unassigned requests
  have no master chat and stay manual until assigned. Segment
  caps are enforced in addition to the cell cap. Cells also
  store a max-concurrency cap (default 3, pauses new work while that many requests are
  `working`), default model/effort (a request’s own values win), an auto-compaction
  threshold, and an optional turn-timeout override. The Cell master drawer shows the
  selected cell’s ticker, policy, activity, and chat.
- Per-cell auto-compaction: `cells.autocompact_percent` defaults to 80 and accepts 1–99.
  Every request session passes it to the harness: OpenCode gets `compaction.auto` plus a
  percentage `buffer`, and Claude gets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` plus
  `autoCompactEnabled`. Unassigned requests use 80; KB, master, setup, and summary
  sessions keep the harness/global behavior. No brain-side transcript summarization or
  token accounting is involved.
- Turn ceilings: `APS_TURN_TIMEOUT_MS` defaults to 30 minutes (1,800,000 ms) and accepts
  1 second to 4 hours; an invalid value fails startup instead of falling back. A cell can
  raise or lower its own ceiling with `cells.turn_timeout_ms`, which applies to its
  request, master, and summary turns; KB, setup, and unassigned sessions use the
  brain-wide default. A timeout emits an error naming the value and the request or
  session, writes `engine.timeout`, kills the child, and still finishes with `done`.
- Desktop terminal: a sidebar **Terminal** action attaches to a PTY (`node-pty`) owned by
  `agent-process-segments-terminal.service`, independent of every agent session. Hiding
  the panel only detaches; sessions stay listed with a status dot, the sidebar shows live
  and exited session counts, and reopening replays scrollback. Replay starts at a safe
  ANSI boundary; each socket has an 8 MiB outbound backlog cap, a 1 MiB inbound frame
  cap, a 256 KiB input cap, and a 30 s heartbeat, and the panel auto-reconnects after
  transient drops. An oversized paste closes only that socket and prints a notice in the
  scrollback instead of auto-reconnecting, so the still-live shell can be reattached
  after the paste is split. The panel open flag and selected session are stored in
  `aps-terminal-layout:v1`, so a reload restores the panel and tab
  (maximize stays session-only). Opening the panel uses the atomic
  `POST /api/terminals/ensure`, so two tabs opening together share one auto-created
  shell; the creator's unmount cleanup is conditional (`onlyIfUnattached=1`) and never
  kills an attached session. Only the tab in the focused browser window sizes a shared
  PTY; a visible but unfocused tab is a passive viewer. If the shared session disappears
  before this tab attaches, the first `terminal session not found` makes one re-ensure and
  reattach; a second failure clears the stale id and surfaces the error instead of
  looping. Open panels are kept in sync by a same-origin `aps-terminal-sessions:v1`
  storage ping: a create, close, or ensure re-fetches the list in the other tabs, and a
  removed selected session falls back to a live one. A visible panel also reconciles every
  5 s and on visible/focus, which catches natural exits and changes from another client
  while hidden panels pause. Only the strip is shared, not scrollback or input. An
  explicit tab close kills the shell; at the four-session cap the oldest exited sessions
  are evicted before creation is refused with an actionable error that says to close a
  terminal tab. After `+` creates a shell, the panel re-reads `GET /api/terminals` so any
  evicted exited tabs disappear immediately. The desktop panel and the request drawer
  build xterm from one shared option set (`src/web/src/terminalOptions.ts`), so the font,
  cursor, theme, and 5000-line scrollback cannot drift between them.
  The daemon is a separate user unit, so shells and scrollback survive a brain restart;
  a daemon restart or host reboot still loses them. In daemon mode a normal brain
  shutdown only disposes client sockets; the in-process fallback still closes its PTYs.
  `GET /api/terminal` reports `persistent` and an optional `unavailableReason`; the panel
  labels daemon-backed sessions `Persistent` and the in-process fallback with a restart
  warning. A restored panel that finds `daemon-unavailable` shows an explicit
  outage-specific notice with a dismiss button instead of vanishing. A
  `disabled` (`APS_TERMINAL=0`) result shows no panel or notice at all, even with a stored
  open layout; an older server that omits the reason keeps the combined notice.
  `APS_TERMINAL_DAEMON=0` is the explicit in-process escape hatch. A missing daemon returns
  `available:false` and `503` for session work. The UI hides the action below
  `md`. There is no in-process operator auth (D160): the SPA renders the shell directly,
  the bundled `aps` MCP proxy calls the loopback brain without credentials, and the
  session API and socket are open to anyone who can reach the port. A non-loopback bind
  still needs `APS_ALLOW_REMOTE_BIND=1`. The raw `Host` is checked against the exact
  allowlist before the Origin guard, including this route and its WebSocket handshake.
- Live master verification: a stalled dispatch request was prodded by the real OpenCode
  agent (`MASTERPROD` / `READY FOR REVIEW`), moved to Review in about 3 s, and logged
  prod, review, and cycle events.
- `KbRepository`: one entry per request (store replaces), list, get by request, and a
  multi-term literal LIKE search (`%`, `_`, and `\` escaped) ranked by title/body term
  hits and recency.
- HTTP: health, request CRUD, patch, transition, drop, seen, clarify start/send/stream,
  clarify snapshot, dispatch, finalize, index, index-all, models, usage, pricing, KB,
  cells, config, budgets, docs, and optional SPA vend with an `index.html`
  fallback. Clarify start/send, dispatch, and finalize accept `?detach=1` to start a turn
  and return immediately.
- Exact `Host` allowlist: every route, including `/health`, the SPA, and `/assets/*`,
  checks the raw `Host` before routing and returns `403 forbidden_host` for an unknown
  name. `APS_ALLOWED_HOSTS` adds exact `host`/`host:port` entries to the derived loopback,
  bind-host, and `APS_ALLOWED_ORIGINS` hostnames; a malformed entry fails startup. The
  terminal WebSocket is rejected at the handshake before attach.
- In-app Help: a sidebar **Help** row opens a full-height documentation overlay, grouped
  by manifest order from `GET /api/docs`, with an article, sticky “On this page” anchors,
  “Copy as Markdown”, in-app doc links, external links in a new tab, and screenshots via
  `GET /api/docs/assets/*`. Mermaid fences render as lazy-loaded, dark-theme SVG diagrams;
  the original fenced source still powers Copy as Markdown and appears as the fallback
  when Mermaid fails. Diagram labels use the app's own font stack, so a Help capture does
  not depend on the host's Mermaid fallback. `?help=<slug>` deep-links a page and back/forward move between
  pages. The manifest is an explicit list in `src/server/src/docs/manifest.ts`; docs are
  read from `APS_DOCS_DIR` (default `<cwd>/docs`) and traversal is rejected. A GitHub icon
  beside the Help row opens the public source repository in a new tab.
- Engine: one persistent child per request, buffered live turns with reattach,
  transcript and session persistence, `--resume` on later spawns, agent status
  transitions, `done`/`error` events, KB session with read-only tools, dispose on
  terminal transitions. Every turn arms one watchdog for its total lifetime: the cell's
  `turn_timeout_ms` when set, otherwise `APS_TURN_TIMEOUT_MS` (default 30 minutes, range
  1 second to 4 hours; an invalid value fails startup). A timeout emits an error naming
  the value and the request or session, kills a silent child, records `engine.timeout`,
  and finishes with `done`. Early exits and timeouts include capped child stderr. A
  harness-reported error result fails the turn once: one `error` event, one persisted
  `⚠` line, and one `engine.result` log entry; a parser-emitted error is never dropped
  from the saved transcript. The turn model falls back to `APS_DEFAULT_MODEL`; OpenCode
  defaults to `opencode-go/deepseek-v4.1-flash` instead of its slower free default.
  First-turn prompts use one builder that keeps a stable role/process prefix ahead of
  the ticket, branch, cell context, and intake text; resumed sessions send only the new
  user message. Claude Code and OpenCode own provider cache breakpoints, so the harness
  adds no synthetic cache flag or config key.
- Usage tracking: both parsers normalize token counts and harness-reported cost into a
  `TurnUsage`; the engine writes one `usage_events` row per completed turn for request,
  master, KB, and setup sessions. A harness-log adapter also captures completed work
  from a human-owned request TUI as `source = 'human_tui'` rows: Claude reads its JSONL
  transcript and advances the saved headless baseline so the next resume cannot double
  count, while OpenCode reads its local session store read-only. TUI rows keep the
  request/cell/segment attribution but never create a segment turn. Provider-reported
  cache read and cache write tokens and whether the provider supplied each field are
  stored on the row and carried through daily rollups. `GET /api/usage` returns
  reported, estimated, and total cost plus UTC bucket series, model/cell/request groups,
  a cell-by-segment breakdown, and `coverage` with the raw/rollup boundary and the live
  retention window; `source` filters structured turns from human TUI usage. Request
  turns carry the process segment that ran them, and per-request segment visits record
  wall-clock and active turn time; the breakdown sums every revisit. Older history is
  preserved as daily rollups (including the segment dimension) before raw pruning, so
  all-time totals survive pruning. The **Usage** page follows the sidebar's focused cell,
  with optional process-segment and model scopes and a URL that restores them (`?cell=`,
  `?segment=`, `?model=`). A restored cell is selected in the filter before the shared
  cell list loads, and its usage is not requested until that list confirms the id. A
  `?cell=` that no longer resolves keeps its `Unknown cell (<id>)` filter option, shows
  a deleted-cell state with **Show all cells**, and is never requested from `/api/usage`.
  A response for a scope the operator has since left is dropped, so the newest range,
  cell, segment, model, or refresh always wins.
  The **By cell** and **By cell and process segment** rows are click-through
  scope controls: a cell row focuses that cell and clears the segment, and a cell/segment
  row focuses both (null segment becomes `unattributed`). Unassigned and deleted-cell
  rows stay inert. The **Top requests** rows open the request drawer through `?request=`
  without changing the active cell or segment scope; the request label is a button and the
  row is clickable, an empty request id stays inert, and an unassigned request still
  opens. Closing the drawer reloads the current breakdown in place with the same range and
  scope, so a renamed request shows its new label; opening still does not refetch.
  The **By model** rows scope the page to that model; an empty key is the
  `Unknown model` bucket, and the scope line's **Clear model filter** control preserves the
  cell/segment scope. Cycle time follows the model too: a visit's wall time is split across
  the models whose turns overlapped it, and a visit with no turn stays in the unknown
  bucket. Turn models recorded before the model column existed are backfilled once from
  retained raw usage rows, so only pruned turns stay unknown. The budget card stays
  overall/per-cell. Segment
  names follow the effective process: the
  cell's own policy, or the global template for a cell that inherits it, in the selector,
  scope line, and each table row. It shows reported-versus-estimated cost
  and a stacked token timeline (input, output, cache, and reasoning) for the same buckets,
  per-cell/per-segment cost
  and cycle time, the raw/rollup boundary, the retention window, and provider-reported
  cache read/write totals with a derived hit rate. The cache values and the rate use the
  recorded presence: an unreported field renders `—` independently, while a
  provider-reported zero renders `0` (or `0%` for the rate).
  The request drawer's compact per-request card shows the same cache pair and hit rate.
  Unknown cost stays null and renders as unknown, never zero.
- Model pricing: an operator-maintained `model_pricing` table stores effective-dated USD
  rates for input, output, cache read, cache write, and reasoning tokens. The Config page
  lists, adds, and removes rows with a source citation; `GET/POST /api/pricing` and
  `DELETE /api/pricing/:id` expose the same data. Estimates apply only to harness-
  unreported turns whose exact model has an effective row, so reported cost always wins.
- Cell wizard failure handling: draft sync shows an inline error with Retry after 5 s
  instead of an endless “Starting setup chat…” spinner. Chat transport errors get an
  inline retry that remounts the setup chat without closing the wizard.
- Stream parser: the full claude stream-json mapping (init, deltas, tool_use,
  tool_result, result) with ordered transcript, duplicate-text protection, capped tool
  output, and error-result detection (`is_error` or an `error*` subtype) that emits one
  `error` event. OpenCode error events follow the same engine path.
- Worktrees: `aps/<id>` branch per request (legacy `sbox/<id>` reused when it is the
  only ref), reuse of an existing checkout, branch kept on removal, scratch fallback
  when git is unavailable. A terminal transition retires a legacy `sbox/<id>` after the
  checkout is removed; a startup/hourly sweep catches older terminal rows. Both rename
  a lone legacy ref, delete one already contained in `aps/<id>`, repair a stored branch
  whose legacy ref is gone, and never touch live, checked-out, or diverged branches.
  `npm run migrate:branches` remains the dry-run/manual recovery command. It opens the
  live database through `openExistingDb` without migrating or reconciling it. A dry run
  opens read-only, never checkpoints or recovers the WAL, and skips the owner-only mode
  repair so a readable database owned by another user can be inspected; `--apply` opens
  read-write, tightens the database and sidecars, and writes the row updates. With
  `--prune-orphans` it also archives orphan `sbox/*` refs under `refs/sbox-pruned/`
  before deleting them; checked-out orphans are skipped.
- Request workdirs: `npm run repair:permissions` tightens existing `requests/` dirs to
  `0700` and session/transcript/harness config files to `0600` (dry run by default;
  `--apply` to change). It never recurses into `cwd/` checkouts and refuses a symlinked
  `requests/` root (exit 1) instead of chmodding through the link. A missing state file is
  empty; an unreadable or invalid one is reported and moved to
  `<name>.unreadable-<timestamp>-<random>` (`0600`) before the next write.
- Upgrade evidence: `npm run repair:upgrades` tightens the shared `~/.aps-cutover` root,
  `~/.aps-cutover/upgrades`, and each direct run directory to `0700` and each top-level
  `db-backup.sqlite` to `0600` (dry run by default; `--apply` to change). It never follows
  a symlinked `upgrades/`, deletes anything, opens the database, chmods the `latest`
  symlink, or touches `~/.aps-cutover/runs`.
- Cutover evidence: `npm run repair:runs` tightens the shared `~/.aps-cutover` root,
  `~/.aps-cutover/runs`, and each direct run directory to `0700` (dry run by default;
  `--apply` to change). It never follows a symlinked `runs/`, deletes anything, descends
  into `dist/` or `backup/`, reads or changes run contents, chmods the `latest` symlink,
  or touches `~/.aps-cutover/upgrades`. Both evidence repairs skip a symlinked root while
  still scanning its subtree through the link. Both deploy scripts warn at launch when an
  existing shared root is not `0700`, naming the matching repair command, and never
  change the mode themselves.
  All three repairs share the `maintenance/permission-repair.ts` engine and the
  `maintenance/repair-cli.ts` core; `repair:permissions` refuses a symlinked `requests/`
  root, and they otherwise differ only in the tree they scan. All three CLIs are usage
  text plus one command spec on the shared `runRepairCli`; only `repair:permissions`
  supplies its own `loadConfig()` data-directory resolver and missing-root wording.
- MCP server (`src/server/src/mcp/server.ts`): stdio server keyed and registered as
  `aps`, scoped by `APS_REQUEST_ID`, proxying to the loopback API. Request sessions get
  `update_request`, `get_request`, `list_requests`, `spawn_request`, `index_to_kb`; the
  KB session gets `search_kb` and `list_kb`. `GET /api/kb?q=…&limit=…` backs the search
  tool. Brain calls have an `APS_MCP_TIMEOUT_MS` ceiling (default 15 s) and return an MCP
  `isError` result, so a stalled loopback call cannot hold the agent forever. The proxy
  calls the loopback brain directly with no credential (D160). The harness injects no
  operator token into the MCP child or the agent shell; generated MCP configs are
  `0600`. Proof scripts need no credential, and `migrate-paths` remains `/health`-only.
- Harness seam (`clarify/harness.ts`): per-session config prep, spawn, parser, and model
  probe behind one interface, with a cached registry of `claude` and `opencode` adapters.
  `APS_HARNESS` (legacy `SBOX_HARNESS`) sets the process default; each cell can store
  its own `harness`, and a request can override its cell. Resolution is request, then
  cell, then the process default. Cell masters and summary sessions use their cell;
  setup, KB, and unassigned sessions use the default. Claude runs one
  long-lived `claude -p` stream-json child; OpenCode runs
  `opencode run --format json --auto --standalone` per turn, injects config through
  `OPENCODE_CONFIG_DIR`, sets `OPENCODE_CONFIG_PROJECT_DISABLE=1` so project/ancestor
  config cannot override it, strips `OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT` from the
  child env, resumes with `--session`, and probes `opencode models`. Known ids carry
  catalogue labels (`opencode-go/deepseek-v4.1-flash` is `DeepSeek V4.1 Flash 1017`),
  and `OPENCODE_FALLBACK_MODELS` keeps the cell picker usable when the probe fails.
  Session ids are pinned to their adapter in `session.json`; model catalogs are per
  harness.
- User MCP servers are merged into request sessions: Claude reads user/local/project
  definitions from `~/.claude.json` and `<cwd>/.mcp.json` and adds
  `mcp__<server>__*` allow rules, merging in the CLI's local > project > user precedence
  with the winning entry used whole; OpenCode merges `mcp` entries from the global
  `opencode.json`/`opencode.jsonc`, both read as JSONC (comments and trailing commas
  accepted, JSON5 not), and runs with `--auto`. Project/ancestor config is disabled with
  `OPENCODE_CONFIG_PROJECT_DISABLE=1`; a regular file found at the session cwd or an
  ancestor is named once on stderr by path only; process-level config env overrides are
  stripped, not merged. Read-only KB sessions exclude user servers and plugins. The
  bundled `aps` key is reserved: a user entry with that name is
  replaced by the bundled server, with a one-time warning naming its config file and
  scope. A missing config file stays silent; one that exists but is unreadable or
  malformed is named once on stderr and in the `harness.mcpConfig` error-log record, and
  the session continues without those servers.
- Installed plugins reach OpenCode too: `commands/**/*.md` become `commands` templates
  and `skills/*/SKILL.md` become skill paths in the generated config, with plugin-prefixed
  names that match `/api/commands`. Verified end to end (`/demo-plugin:hello` →
  PLUGINOK, skill invocation → GREETOK).
- OpenCode verified end to end on this host: 44 probed models, a 50 s clarify turn with
  tool cards and `tools.aps.*` MCP calls, a 20-message persisted transcript, session
  resume after a brain restart with correct recall, a KB turn with read-only
  permissions, plugin command/skill mapping, a merged user MCP server
  (`tools.userserver.list_kb`), and a target-repo worktree write that stayed off the
  main checkout.
- Plugin manager: shallow clone, optional monorepo subdir, manifest verification,
  hook and MCP stripping, replace-on-reinstall, slug-guarded removal, and slash-command
  discovery from `commands/**/*.md` and `skills/*/SKILL.md`. Local directory sources are
  accepted in addition to `http(s)`, `git`, and `ssh` (D9).
- SPA (`src/web`): Vite + React 18 + Tailwind v3, dark by default. Six board columns
  (Requests, Plan, Implement, Review, Merge, Finalize) with in-app card drag to any lane
  (external drag data ignored; a drop is honoured only when the drag started on this
  board, so foreign text/file/link drags keep their default behaviour) and header drag or
  Left/Right keyboard moves to reorder the lanes (order kept per browser and validated
  against the six lane ids, unknown lane drags ignored, announced through a live region),
  a cell bar with inline create/rename/delete, a
  create modal, a
  Finalize-column **Index all** control with a four-second two-click confirm, a
  right-side request drawer with editable fields and two-step confirms (mounted per
  request, so switching requests discards unsaved edits and drops a superseded row,
  usage, or workflow-stream response), assistant-ui
  chat with markdown and tool cards, slash-command autocomplete from `/api/commands`,
  a skills page, and a knowledge-base page with the `__kb__` chat. Single-origin vend
  was verified against the built server: `/` and client-side routes serve `index.html`,
  `/api` still returns JSON, and hashed assets are served. Unknown routes return
  `{ "error": "not_found" }` whether or not a build is present. Headless Chromium runs
  (`scripts/ui-smoke.mjs`, `UI_MOBILE=1` for a 390 px viewport; Puppeteer required, or
  pass `--allow-missing-puppeteer` to skip deliberately) create a request and a cell,
  remove both on success, failure, and interrupt, open the drawer and chat, confirm the
  drawer resolved the request's harness and loaded at least one model option, open Help
  and confirm its Getting started Mermaid diagram renders as an SVG, and open the Config
  page with no page or console errors. The smoke waits on the six exact board-lane ids
  and asserts `data-testid` hooks, accessible `aria-label`s, and Help `data-slug`s,
  not visible copy; `scripts/ui-smoke.test.mjs` guards all three plus the shared
  exact-id/single-owner selector contract.
- Mobile shell: the sidebar is off-canvas with a hamburger below `md`, board columns
  scroll horizontally with snap, and the drawer fills the screen. A 390 px Chromium run
  verified the menu, board scroll, and full-width drawer.
- Durable route and chat: `?page=`, `?cell=`, `?request=`, and the Usage `?segment=` and
  `?model=` scopes restore the view on reload, as do the Scorecards period and
  `?view=flat` layout;
  `GET /clarify` reports `active`;
  a structured chat (cell master, KB, or the request fallback) hydrates the snapshot and
  reattaches to a live turn, showing a working indicator and streaming text. Verified by
  reloading Chromium mid-turn and seeing the same turn continue.
- Structured chat controls (cell master, KB, and the request fallback): composing while a
  turn runs queues the message under the per-request
  `aps-queue:<requestId>` localStorage key and drains in order when the turn ends. A
  restored queue waits for `GET /clarify` to report whether a turn is live, so a reload
  mid-turn does not push it into the running turn; `POST /clarify/send` refuses with
  `409 turn_active` while a turn runs and the client requeues the text. Queued items
  are claimed under a per-request Web Lock before sending, and tabs mirror the queue
  through `storage` events, so two tabs deliver each message once. Every outbound send is
  journaled under `aps-queue-inflight:<id>` before its POST: a queued item carries
  `kind: "queue"` and a direct composer send journals `kind: "direct"` without touching
  the queue. If the tab dies before the send is accepted, the next mount proves delivery
  from the transcript or puts the text back at the front. Queue and direct claims
  reconcile separately. A queue left under the pre-rename
  `sbox-queue:<id>` key is migrated on first load and the legacy key is removed. Stop
  calls `POST /clarify/stop`, kills the child, saves the partial transcript, keeps the
  saved session for the next message, and clears the queue so the human can interject.
  The request drawer's Thread pane is a real harness PTY (`claude` or `opencode`) in the
  request worktree, with the same generated MCP config, model/effort, plugins, and saved
  conversation as the structured turns. A server-side lease keeps one driver at a time:
  an idle TUI is stopped before a master turn, an actively used TUI defers that candidate
  to a later cycle, and the pane disables input and reattaches after the turn. Request
  harness sessions live in their own pool (capped at four) and are excluded from the
  desktop terminal list, badge, and four-shell cap. When the daemon is unavailable or
  `APS_TERMINAL=0`, the pane shows Retry and falls back to the legacy request text chat.
  The cell-master and KB chats keep the Chat/Terminal/Agent log renderer switch, fullscreen,
  and height resize; their Terminal view is still a transcript renderer, not a PTY.
  The drawer follows a turn it did not start: while the request row reports `working` it
  streams the running turn into the pane's transcript view, and when the turn ends it
  adopts the saved transcript, the row, and the usage card without a reload. A row poll
  every 5 s drives that (immediate on return-to-visible, paused while hidden and for a
  terminal request) and never reseeds the editable form, so unsaved edits survive.
- One thread across segments: the drawer renders the same terminal for clarify, dispatch,
  review, and finalize (terminal states stay read-only), so the human can interject at
  any point in the workflow.
- One cell list: `App` owns the SPA's cell list through the `useCells` feed and shares it
  with the sidebar `CellBar`, Config, Usage, Scorecards, the cell master drawer, and the
  request drawer. A sidebar delete, create, or save and a Config master toggle appear
  everywhere without a remount or a second per-page cell load; page mounts and the master
  poll do not fetch cells. Deleting the selected cell clears the sidebar selection and
  closes the master drawer; an open Usage view clears its cell and segment scope,
  Scorecards drops the focused report, the master drawer shows a non-actionable deleted
  state, and an open
  request assigned to that cell shows Unassigned so a save cannot send the missing id.
- Cell master detail: a `Cell master` button above `+ New request` opens a dedicated
  drawer with status, last/next run, the enabled cron loop and prompts, activity, and the
  master chat. `?master=1` restores it. **Configure** in that drawer opens the cell editor
  with the cell's saved policy (falling back to the global template only when the cell has
  none).
- Cell scorecards: a configurable summary cron writes a persisted markdown report per
  cell over a trailing window (default every 6 hours over 6 hours). The scheduler scans
  every 30 seconds, catches up a missing/overdue report once, serializes generations, and
  backs off a failed cell for `min(interval, 30 min)`. The all-cells
  `GET /api/summaries/status` derives its last/next run times from one grouped
  latest-per-cell query instead of one lookup per cell; a cell-scoped status read keeps
  its single-cell lookup, and the due-cell scan uses the same one grouped read. Facts are
  gathered before the
  model call: request counts by state/status, created/updated/completed/dropped, stalled
  work, `master_events` activity, follow-up titles, skip reasons, and the prior window.
  Each cell has an internal read-only `__summary__:<cellId>` session, separate from the
  master chat. If OpenCode refuses to resume that session because its recorded directory
  no longer exists (for example after a data-directory move), the service forgets the
  saved harness session id and retries once as a fresh session; transcript and usage are
  kept, the recovered attempt counts as a success, and other failures keep the normal
  backoff. Reports are stored in `cell_summaries`; the Cell master drawer shows the
  latest scorecard, up to five reports in a selectable generation-time period (default
  last 72 hours; presets or a custom local date-and-time range; no paging), and **Run
  scorecard now**. A dedicated **Scorecards** page
  groups every cell's persisted reports by generation time (default last 72 hours;
  `24h`/`72h`/`7d`/`30d`/`All`, or a custom local start/end date and time range, newest first,
  earlier history collapsible, **Load older** in 25-report pages). The applied period is
  kept in the URL (`72h` omitted) and restored on reload; invalid params fall back to 72h.
  All cells loads each
  cell's newest report in one `GET /api/summaries/latest-per-cell` request with a
  `hasOlder` flag, or shows them as one chronological cross-cell **Flat** feed with
  server-side **Load more** paging, without fetching one summaries request per cell, and
  the page follows the sidebar cell filter. A **Flat** report's cell name selects that
  cell through the same filter and URL as the sidebar. The Config page edits the
  schedule/prompt.
  `retention.cellSummariesDays` prunes old reports while always keeping the newest per
  cell and bounds the page's **All** period. See
  `docs/08-user-workflows.md`.
- Master chat: the reserved `__master__` session gets a read-only board/KB tool set. The
  scheduler appends start, prod, advance, follow-up, cycle, and skip notes to its
  transcript without a model turn. The Config page and the Cell master drawer embed the
  chat. Verified live: the master answered, a prod posted notes, and a request moved to
  Review.
- Refactor audit (`docs/06-refactor-audit.md`): the SPA now type-imports the pure server
  contract instead of mirroring it; sentinel routing, MCP board tools, and plugin
  markdown/fs helpers have one implementation; the drawer's form mapping and terminal
  transcript are extracted. Fixed: dispose-while-live promise leak, engine-exception
  turn-promise leak, board drags waiting on a full turn, illegal drag jumps, orphan cell
  ids, double-slash commands, KB backslash search, drawer edits overwritten on turn
  completion, touch-invisible cell actions, and the fixed-width KB sidebar on phones.
- Spend budgets: an overall monthly budget, warning percentage, and opt-in
  `pauseOnExceeded`/`pauseOnUnknownCost` live in `config.json`; each cell can store
  `monthly_budget_usd`, `pause_on_exceeded`, and `pause_on_unknown_cost`. Budgets use the
  UTC calendar month. Advisory alerts use harness-reported cost; hard caps use reported
  plus estimated cost and return `409 spend_cap` before a new turn. A strict cap also
  refuses work while any current-month turn is unpriced, with `reason: "unknown_cost"` and
  a pricing/clear/disable remedy; a reached cap reports `reason: "cap_reached"`.
  `budget_alerts` stores durable warning/exceeded rows keyed
  by scope, month, threshold, budget, and warning percentage; `GET /api/budgets` exposes
  status, unacknowledged alerts, active `pauses`, and active `overrides`; `POST
  /api/budgets/alerts/:id/ack` dismisses an alert without overriding a cap. A paused scope
  can be snoozed for 15 minutes through the rest of the UTC month with `POST
  /api/budgets/overrides`; `DELETE /api/budgets/overrides/:id` ends it early. Overrides
  live in `spend_cap_overrides`, an overall override admits every scope, a cell override
  admits only its cell, and neither changes `paused`, alerts, or the budget. The Config
  page edits the overall policy, the cell editor edits a cell policy, the Usage page shows
  the same monthly progress, and an app-wide banner surfaces alerts, pauses, and override
  controls. The Usage card and banner share one poll; the card keeps its last good status
  when a refresh fails and offers Retry when budget status cannot be loaded. Snoozing,
  ending an override, saving the overall budget, saving a cell budget/pause in the cell
  editor, or deleting a cell refreshes that shared poll immediately. Unpriced turns are
  reported as unknown or a lower bound, never guessed. Overall pauses block all new agent
  turns and stop every live one; cell pauses are cell-scoped for both. A cap stop
  saves the partial transcript with a `⏸` line, emits `paused` before `done`, keeps the
  harness session for a later resume, and records harness-reported usage. A snooze
  suppresses admission and the in-flight stop for its scope without changing the budget,
  pause reason, or alerts. A grant does not re-evaluate; `GET /api/budgets` reads active
  overrides live. Revoking a snooze re-evaluates immediately, so the cap refuses new turns
  and stops live turns at once; an expiry is enforced by the next evaluation (within 60
  seconds). Master/summary schedulers skip paused cells without backoff; a
  stopped summary is not a failure. The Config page also shows a read-only **Spend cap
  override history** card with active, revoked, and expired rows across retained months,
  granted/extended/expires/revoked timestamps, the optional note, scope/state filters,
  and pagination; history follows the **Spend cap override retention** window and is
  pruned by whole UTC budget month. It is an audit view and does not change the budget,
  pause state, or alerts; a per-event ledger is not built. The **Spend cap overrides** event route can
  deliver a grant or extension while the cap is still blocking and an expiry that leaves
  it blocked again; revokes and pre-authorized under-budget grants are silent, as is an
  expiry still covered by another override.
- Alert delivery: an opt-in HTTPS webhook in `notifications.webhook` sends each
  unacknowledged current-month alert once, in JSON (HMAC-SHA256 signed with the
  timestamped `X-APS-Signature-V2`), Slack, or Discord text format. An independent SMTP
  channel in `notifications.email` sends the same alerts to up to ten recipients with
  implicit TLS or required STARTTLS, optional credentials, a redacted password, and a
  plain-text body. Native bot channels in
  `notifications.slack` and `notifications.discord` post to one default channel per
  provider plus optional per-cell routes, using the same outbox and retry policy.
  `budget_alert_deliveries` is a durable outbox keyed by `(alert_id, destination_id)`;
  it snapshots the alert's scope, threshold, budget, spend, unknown-cost count, and
  timestamps at enqueue, so delivery history survives budget/threshold/cell changes and
  month rollover even after the alert row is deleted. It retries transient failures per
  destination, honors `Retry-After` and Discord `retry_after`, skips
  acknowledged/prior-month/deleted-alert/stale-destination rows, and prunes terminal rows
  under `retention.budgetAlertsDays` (default 400; `0` = forever). The current UTC month
  is always kept, pending/in-flight rows are never pruned, and an expired acknowledged
  alert leaves its snapshotted delivery history until the delivery row itself expires. The
  Config page edits and tests all four channels, and
  `GET /api/notifications/status` reports per-channel and per-destination queue state. A
  **Delivery history** card lists recent budget and event attempts with type/channel/status
  filters, pagination, sanitized errors, and a guarded Resend; delivered rows are
  immutable, a chat row is resendable only while its destination still matches, a budget
  row whose alert was deleted is history-only and returns `alert_deleted`, and an event
  row requires its kind/channel route to remain enabled (`event_disabled`). Budget and
  event rows are merged newest-first; event rows expose only the safe classification
  fields, never the payload. Resend and history never return a destination or payload.
  An opt-in **Event notifications** card routes failed request turns, master turn/cycle
  errors, scorecard generation failures, and spend-cap override grants/extensions/expiries
  to the same webhook/email channels, per event kind and channel, with optional per-cell
  allowlists and a configurable coalescing window (default 60 minutes, 1–1440);
  `notification_event_deliveries` dedupes failure kinds by the windowed signature and
  override events by override/change/expiry, sends classification-only payloads, and
  shares the retry/signing rules while using its own `retention.notificationEventsDays`
  window (default 400; `0` = forever). An overall spend-cap override has no cell, so
  routes do not filter it. A cap-stopped scorecard, the already-running guard, and a
  deleted cell do not notify. Delivery is advisory and never blocks budgets, turns, master
  cycles, scorecards, or the in-app banner.
- Settings: `$XDG_CONFIG_HOME/agent-process-segments/config.json` (or `APS_CONFIG`) holds
  the master switch, interval, the scorecard policy (`enabled`, `intervalMinutes`,
  `windowMinutes`, `prompt`), usage retention (`retentionDays`), master activity
  retention (`masterEventsDays`), scorecard retention (`cellSummariesDays`), budget
  alert retention (`budgetAlertsDays`), notification event retention
  (`notificationEventsDays`), spend-cap override retention (`spendCapOverridesDays`),
  request
  artifact retention (`requestArtifactsDays`), spend budget (`monthlyUsd`,
  `alertAtPercent`, `pauseOnExceeded`, `pauseOnUnknownCost`), webhook delivery (`enabled`, `url`, `format`,
  `secret`), email delivery (`enabled`, `host`, `port`, `secure`, `username`, `password`,
  `from`, `to`), Slack/Discord bot delivery (`enabled`, `botToken`, `destinations`,
  `defaultChannelId`, `routes`), and event routes (`failedTurns`/`masterErrors`/`summaryFailures`/`spendOverrides`
  with `webhook`/`email` booleans, `coalesceMinutes`, and per-cell `routes`), validated
  with zod and written atomically. Each saved
  block is merged over defaults on load, including older files written before a block
  existed. Each block and notification channel also validates on its own: one invalid
  unit falls back to that unit's defaults, is reported as `settings.invalid` with its
  `block` name, and leaves the rest of the file intact; only an unreadable or non-JSON
  file falls back to all defaults. Loading never rewrites the file. Before the first save
  after an unusable load, the raw file is copied to a sibling `config.json.invalid-<UTC>`
  (owner-only, never overwriting an earlier copy); a failed copy refuses the save and
  reports `settings.backupFailed`. `GET/PATCH
  /api/config` expose all blocks and redact the signing secret as `secret: null` with
  `secretSet`, the SMTP password as `password: null` with `passwordSet`, and bot tokens as
  `botToken: null` with `botTokenSet`. They also return `warnings`: the units the load
  reset to defaults (`block` null when the whole file was unusable). The Config page names
  each reset block in a banner until the next successful save, and both endpoints also
  return `preservedPath`, the copy this process made (or `null`), and
  `preservedCopies`, every existing copy next to the settings file newest first. The page
  lists those copies beside the banner, including ones left by earlier server runs, so
  the operator can find and delete the originals.
  `process.json` is the global process
  template; each cell snapshots it into `cells.process_json` and the master uses the
  cell policy when present. A missing, unreadable, or invalid `process.json` falls back to
  the derived policy until a valid save; loading never writes, and the first save after an
  unusable load copies the exact bytes to a sibling `process.json.invalid-<UTC>`
  (owner-only, never overwriting) or refuses the save with `process.backupFailed`. An
  unusable file is re-read on every load, so a correction takes effect without a restart,
  while its `process.unreadable`/`process.invalid` report and stderr warning are emitted
  once per distinct state (kind, detail, and file bytes) instead of on every read. A valid
  file is re-read on every load, so a manual edit or deletion takes effect on the next
  tick without a restart; external edits do not notify `onChange`, and
  cells with their own policy keep that snapshot. Only the five newest preserved copies are
  kept; older matching copies are pruned after a
  successful save, and a failed prune reports `process.pruneFailed` without refusing the
  save. `GET/PATCH /api/process` also return `preservedPath`, the copy this process made
  (or `null`), and `preservedCopies`, every existing copy next to the process file newest
  first. The global process editor lists those copies, including ones left by earlier
  server runs; `preservedPath` itself is in memory only. The legacy `idleMinutes`,
  `autoReview`, and `prompt` values
  remain only to derive process defaults when `process.json` is absent. See
  `docs/07-process-segments.md`. This host runs `agent-process-segments.service` from
  `$HOME/agent-process-segments`; its `config.json` and `process.json` live at
  `$HOME/.config/agent-process-segments/`.
- Usage retention and rollups: `usage.retentionDays` (default 90, `0` keeps raw history
  forever) is edited on the Config page and stored in `config.json`. A startup + hourly
  job rolls raw days into `usage_daily` in 31-day chunks, advances the
  `usage_rollup_state` watermark, then deletes raw rows before the UTC-day-aligned cutoff
  in 1000-row batches. The same window bounds the segment cycle-time ledger: closed
  visits and completed turns strictly before the cutoff are deleted in 1000-row batches,
  while an open visit is never removed. Segment cycle time is not rolled up, so its
  all-time view covers the retained window. Queries merge daily and raw usage rows around
  the watermark, so all-time spend totals and monthly budgets survive pruning. It records
  `usage.rollup`/`usage.prune`/`usage.segment_prune` failures, joins overlapping runs,
  and stops during shutdown. Every completed pass persists its reference time and
  raw-usage deleted-row count in `usage_prune_state`; `/api/usage` and the Usage page
  report the latest pass so operators can see the job is running.
- Master activity retention: `retention.masterEventsDays` (default 90, `0` keeps activity
  forever) is edited on its own Config card and stored in `config.json`. A startup + hourly
  job deletes `master_events` older than the window in 1000-row batches. Activity is not
  rolled up; scorecards keep their own `cell_summaries` reports. Rows with
  `action = 'followup'` are never pruned, because they are the deduplication key for
  `FOLLOW-UP:` titles. It records only `retention.prune` failures and joins overlapping
  runs. Deleting a cell removes its non-followup activity immediately; its reserved master
  and summary session directories are discarded too, and a failed removal records
  `cells.cleanup` without failing the delete. Retention windows are independent settings
  with independent save actions.
- Scorecard retention: `retention.cellSummariesDays` (default 90, `0` keeps scorecard
  history forever) is edited on its own Config card and stored in `config.json`. The same
  startup + hourly job deletes old `cell_summaries` report rows in 1000-row batches, but
  always keeps the newest row per cell so `latest()`/the drawer and the scheduler's
  due-ness stay intact. History is not rolled up; a failed table reports one
  `retention.prune` record without blocking the other table.
- Notification event retention: `retention.notificationEventsDays` (default 400, `0`
  keeps event delivery history forever) is edited on its own Config card and stored in
  `config.json`. The same startup + hourly job deletes `delivered`, `failed`, and
  `skipped` `notification_event_deliveries` rows older than the window in 1000-row
  batches; `pending` and `delivering` rows are never pruned. An event delivery row is the
  dedupe record for its epoch-anchored window, which is at most one day, so an expired
  terminal row cannot re-send a duplicate. A failed table reports one `retention.prune`
  record without blocking the other table.
- Spend cap override retention: `retention.spendCapOverridesDays` (default 400, `0`
  keeps override history forever) is edited on its own Config card and stored in
  `config.json`. The same startup + hourly job deletes old `spend_cap_overrides` rows in
  1000-row batches by `period_start`: the month containing the cutoff is kept whole, the
  current UTC budget month is never pruned, and every state in an old period is removed.
  An active override can only exist in the current period. A failed table reports one
  `retention.prune` record without blocking the other table.
- Request artifact retention: `retention.requestArtifactsDays` (default 30, `0` keeps
  request artifacts forever) is edited on its own Config card. A startup + hourly job
  deletes the whole `requests/<id>/` workdir (transcripts, session id, generated config,
  scratch cwd) and leftover `worktrees/<id>` checkouts for terminal requests older than
  the window, plus checkouts with no request row. Non-terminal requests, live turns,
  reserved `__kb__`/`__master__`/`__summary__`/`__setup__` sessions, and unknown folders
  are never touched. Git branches are kept. It records `retention.artifacts` failures
  with counts and the cutoff only and joins overlapping runs.
- Error log: explicit failure paths append NDJSON to
  `$XDG_STATE_HOME/agent-process-segments/errors.log` (`APS_ERROR_LOG`,
  `APS_ERROR_LOG_MAX_BYTES`), size-rotated to `.1`. Covered: startup, invalid settings
  blocks (per block) and process files, unexpected HTTP 5xx, engine turn/exit/timeout
  failures, worktree checkout fallbacks, master turn/cycle failures, PTY open failures,
  and hard-cap enforcement bugs. Normal logs,
  expected 4xx responses, spend-cap refusals, and cap stops are not persisted. See
  `docs/10-error-log.md`.
- Chat slash menu: combines installed plugin commands/skills with skills discovered from
  `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`, and project
  `.opencode`/`.claude`/`.agents` skill directories. Request chats also discover skills
  from the request worktree or target repo. Selecting a skill sends a plain instruction
  (`Use the <name> skill now…`), which works for both harnesses; plugin commands still
  send as slash commands. See `docs/11-skills.md`.
- 2214 vitest cases (one environmental root-skip): 1426 server across 72 files and 788 web across 50 files.
  `npm run check:test-counts` verifies those numbers against a real run in CI. Both suites
  cap Vitest at 4 workers by default (`APS_TEST_MAX_WORKERS=<n>` sets an exact count;
  `0` or `off` uncaps). The manual stress runners forward that override to the suite child
  while still scrubbing other inherited `APS_*` names. Also runs `scripts/smoke.sh` (built brain),
  `scripts/mcp-smoke.mjs` (built brain plus built
  MCP server over real stdio), `scripts/claude-mock-smoke.mjs` (real Claude Code binary
  against a local mock Anthropic API, chosen from `--claude-bin`/`CLAUDE_MOCK_SMOKE_BIN`/
  `PATH` and validated by its `--version` output), and `scripts/e2e.mjs` (built brain +
  deterministic
  mock Claude in an isolated temp DB, all work inside a dedicated `E2E` cell).
  `npm run test:web-stress` and `npm run test:server-stress` run the web or server suite
  three times under four CPU hogs on demand; they fail closed on a failed iteration, a
  dead hog, or a missing report, leave no hog or suite processes behind, and are manual
  (not part of `npm test` or CI).
  The web suite also resolves every local documentation link, image, and Help `#anchor`,
  checks links on Help-served pages against the manifest in
  `src/server/src/docs/manifest.ts`, requires served images and non-Markdown links to
  resolve to a regular supported `docs/screenshots/**` file whose Help URL is exactly its
  `/api/docs/assets/` asset URL, validates the SPA's own Help targets
  from `src/web/src/links.ts` (slug and anchor) while rejecting any literal copy in other
  SPA sources, and rejects duplicate `D<n>` decision headings or repeated
  Context/Decision/Cost paragraphs in `docs/03-decisions.md` (external URLs are never
  fetched); run it alone with
  `npm run check:docs`. External HTTP(S) destinations are checked only by the manual
  `npm run check:docs:external` (D124), which fetches unique targets with a bounded
  `HEAD`/`GET`, reports dead links as `file:line: URL — reason`, and is never part of
  `npm test`, `npm run lint`, `npm run check:docs`, or CI. The corpus currently has no
  extracted external destinations.
  Server tests are guarded against wall-clock sleeps by the `no-restricted-syntax`
  override in `eslint.config.mjs`; the three bounded fail-fast guards carry reviewed
  exemptions, checked by `test/lint-gate.test.ts`.
  Process-spawning server tests carry explicit per-test timeouts: the four integration
  files plus any test that calls `makeApp`, `runProcess`, a child-process or `node-pty`
  spawn API, or a local wrapper that reaches one — including imported/re-exported
  functions, class constructors or methods on constructed instances, and helper aliases
  — must pass an explicit per-test timeout. Pass it as a third `it` argument or as the
  `timeout` option in a second-argument options object such as
  `it('name', { timeout: 30_000 }, fn)`; a fourth numeric argument is ignored in the
  options form. `test/test-timeout-guard.test.ts` enforces it and names the file and
  test. It resolves same-file test-registration aliases such as
  `const posixIt = it.skipIf(...)`, follows local `src/server` imports/re-exports and
  class wrappers transitively, recognizes inline options objects, and treats a direct
  local `util.promisify(<spawn API>)` binding as spawning. Options supplied through a
  spread without their own `timeout`, or through a nonliteral expression with an inline
  callback, do not prove a bound and are reported for governed tests rather than read as
  a three-argument registration. Todo-marked registrations (`it.todo(...)` and inline
  options objects with a statically provable `todo: true`, including bodyless options
  calls) are exempt because Vitest does not run them; `it.skip(...)` and `{ skip: true }`
  still require an explicit bound. Arbitrary higher-order passing (such as callbacks, or
  promisifying through a computed/aliased expression), reflection/dynamic dispatch,
  computed method names, object-literal methods, third-party module internals,
  imported/modifier test aliases, and assignments after declaration remain out of reach.
  Permission assertions share one helper: `src/server/test/tmp.ts` owns `modeOf(target)`, and
  `src/server/test/tmp.test.ts` rejects local copies plus inline `.mode & 0o777` / `0x1ff` /
  `511` masks. `scripts/grant-github-scope.test.mjs` keeps its own local helper and guards it
  the same way.
- Dev-command preflight: direct workspace `test`/`typecheck`/`build`/`dev`/`preview`,
  root `dev`, and `lint:js`/`lint:md` check for project-local
  `tsc`/`vitest`/`eslint`/`markdownlint-cli2`/`vite`/`concurrently`/`tsx` and print an
  `npm ci --include=dev` hint instead of a raw `not found`; root
  `typecheck`/`test`/`build`/`e2e` inherit the check from their workspace scripts. The
  shell half of `lint` also needs `bash` and `shellcheck` on `PATH`, and the workflow half needs
  `actionlint`.
- Claude verified against the real 2.1.330 CLI via `scripts/claude-mock-smoke.mjs`: a
  streamed turn with an `mcp__aps__*` tool call, merged `aps` plus user MCP config,
  `--resume` after a brain restart, and a model probe returning `source: "probe"`. No
  Anthropic account was needed; the mock API answered the Messages stream and the
  `StructuredOutput` probe tool.
- Deployment: the systemd user unit in `deploy/agent-process-segments.service`, the VPS
  runbook in `deploy/vps.md`, the reviewed `deploy/cutover-vps.sh` (`npm run
  cutover:vps`) for a live self-hosted migration that must survive its own service stop
  and that reconciles the terminal daemon unit on the default layout without restarting an
  active daemon,
  with automatic bounded retention of `~/.aps-cutover/runs/` in `0700` run directories
  and `--keep-runs`/`--keep-days`/`--no-prune`, and `deploy/upgrade-vps.sh` (`npm run
  upgrade:vps`) for upgrading an already migrated host. The upgrade detaches, drains
  turns, snapshots the database and build, installs
  dependencies only when the lockfile moved, rebuilds, reconciles the terminal daemon
  unit without restarting an active daemon, restarts, verifies the new build, and rolls
  back in place; each run leaves evidence under `~/.aps-cutover/upgrades/` in a
  `0700` directory, the `db-backup.sqlite` snapshot is `0600`, and bounded retention
  (`--keep-runs`/`--keep-days`/`--no-prune`) prunes older runs after every terminal state.
  The same retention can be run by hand with `npm run prune:upgrades`.
  Runs and snapshots left by an older version are tightened with `npm run repair:upgrades`
  (dry run first), and cutover run directories and the shared `~/.aps-cutover` root with
  `npm run repair:runs` (dry run first). Both deploy scripts warn when an existing shared
  root is not `0700` and leave it unchanged.
  This host runs `agent-process-segments.service` from `$HOME/agent-process-segments`
  with APS paths, bound to `127.0.0.1:7391`; SPA and API are served with `/api` winning
  over the SPA fallback, and unknown routes return `{ "error": "not_found" }`. The
  legacy `sandbox-harness.service` is disabled and its unit/drop-ins are backed up under
  `~/.aps-cutover`. `loginctl enable-linger` is set so the user manager starts at boot.
  The unit runs sandboxed (`NoNewPrivileges`, `PrivateTmp`, `PrivateDevices`,
  `ProtectProc=invisible`, `ProtectSystem=full`, the kernel protections,
  `RestrictAddressFamilies`, `UMask=0077`) at about 3.8 offline `systemd-analyze
  security` exposure; `npm run lint` pins the directives and a 4.8 ceiling. The rejected
  and deferred directives, and the manual `npm run probe:sandbox` that produced the
  evidence, are in D114.
- E2E API workflow: `npm run e2e` boots the built brain with a temp DB and deterministic
  mock Claude CLI, creates a dedicated `E2E` cell, and covers clarify, dispatch,
  master prod/review, follow-up creation, per-cell master chat, finalize, and the
  concurrency cap. It never indexes into the KB and asserts the KB stays empty. The
  JavaScript proof scripts build their child env through `scripts/e2e/env.mjs`
  (`scrubEnv` + `buildPinnedEnv`): host `APS_*`/`SBOX_*` settings and API credentials are
  dropped, then paths, ports, harness, and the mock binary are pinned. The Claude and MCP
  smokes keep deliberate `SBOX_*` pins for legacy-alias coverage, and `mcp-smoke` now
  fails when a tool round trip does not persist. The MCP smoke's brain also pins
  `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `OPENCODE_CONFIG_DIR` under its temp dir, so
  its skill catalog cannot read host config. `npm run test:e2e-env` auto-discovers
  `scripts/**/*.test.mjs` and guards the builders, their call sites, the screenshot
  script's missing-Puppeteer policy, its bundled-font wait, its paint freeze before each
  capture, its stale
  screenshot artifact sweep, its pinned visible fixture root and its 256 MiB fixture-root
  free-space precondition, its capture lock and bounded stale-lock recovery, its
  environment report and
  staged-vs-committed hash/`--check-unchanged` mode, its verified Chrome archive install
  helper, its two-run byte-stability driver (each run under a different `TMPDIR`), its
  per-route
  platform-font fingerprint (every captured route's visible text owners, not one
  brand title) and refusal/accept
  path, the exact six-lane board waits in both scripts, their shared selector contract
  (exact test-id matchers, single-owner hooks, the harness-terminal thread with pinned
  phase/view literals and a fallback-only ClarifyChat), both hook/slug contracts, their
  interrupt cleanup, the temp-dir reaper's argument and exact-name matchers,
  the clean-host screenshot-smoke
  wiring, the GitHub credential-scope preflight, the web fake-timer wait scanner, the
  repair umask runner, and the offline external-link classifier. CI
  runs the E2E and MCP stdio smoke steps with the same hostile `SBOX_*`/`APS_*`
  overrides (including `APS_REQUEST_ID`/`SBOX_REQUEST_ID`) exported, so a regression
  that leaks the host env into either proof fails the build;
  `src/server/test/ci-workflow.test.ts` fails if the two blocks drift.
- CI: the published workflow at `.github/workflows/ci.yml` (a byte-identical copy of the
  `deploy/ci-workflow.yml` template) installs the build toolchain plus
  `shellcheck` and the pinned actionlint binary, then runs `npm ci`, an
  `npm audit --omit=dev --audit-level=high` runtime dependency gate, lint (ESLint, the
  bash/ShellCheck shell gate, actionlint over the templates and the published workflow,
  the systemd unit check, and Markdown), typecheck, the full test suite (which re-runs the
  server suite under `umask 077` via the root `test:server-umask` script), the build, the
  E2E workflow, `scripts/smoke.sh`, and `scripts/mcp-smoke.mjs` on pushes to `main` and
  on pull requests. It also re-runs the web suite with `NODE_ENV=production` to exercise
  the inherited-production React resolution. The narrower `npm run test:umask` remains
  available for targeted local runs of the fixture and four permission-repair suites under
  `umask 0077`, but it is not part of the `npm test` chain. Edit the template, copy it over
  the published file, and let
  `src/server/test/ci-workflow.test.ts` fail if the two diverge; it also fails if the
  workflow drops the `npm test` step that carries the umask pass.
  A push that adds or edits a file under `.github/workflows/` also needs a
  `workflow`-scoped credential: run `npm run check:github-scope` first (exit 0 is the only
  green light, 1 means a classic token is missing `workflow` or `repo`/`public_repo`, 2
  means it could not be classified) and follow invariant 47 instead of using a deploy key.
  If the scope is missing, run `npm run grant:github-scope` from an interactive terminal;
  it wraps the refresh and, outside a TTY, prints the command instead of blocking. A
  non-interactive caller can add `--device-code-file <path>` to start the refresh as a
  detached child: the helper writes the 0600 code/URL handoff, exits 3 while approval is
  pending, and the result is verified later with `npm run check:github-scope`.
- Clean-host screenshot smoke: `deploy/screenshot-smoke-workflow.yml` is the source
  template for `.github/workflows/screenshot-smoke.yml`; publish it byte-for-byte with a
  `workflow`-scoped credential. Once published it runs daily, on manual
  `workflow_dispatch`, and on a pull request labeled `screenshot-smoke`. It installs a
  pinned Puppeteer and the recorded Chrome for Testing through
  `scripts/e2e/install-capture-chrome.mjs`, which verifies the archive SHA-256 and fails
  on a mismatch. It refuses an active `agent-process-segments-terminal.service`, removes
  any DejaVu package the runner supplies and fails if `fc-list` still finds a DejaVu
  family, runs the two-run `scripts/screenshot-byte-stability.mjs` check with a different
  `TMPDIR` per run, then runs `node scripts/screenshots.mjs --check-unchanged` against
  that font-free host before `scripts/screenshot-smoke.sh`. The smoke fails unless the
  capture logs the persistent-daemon proof and rewrites `docs/screenshots/terminal.png`
  during the run; no capture is added to the normal push/PR CI job. The UI fonts are not
  installed by the job: the SPA serves Inter, JetBrains Mono, and the exact Noto Sans
  Symbols 2 and Noto Sans Math subsets from its own build (`src/web/public/fonts/`). The
  capture record's
  `informational.fontPackages` is empty, so the smoke installs no font package; the shell
  smoke also refuses a host that still has a DejaVu family.

## Deviations from the spec

- `better-sqlite3` is v13, not the spec's v9 pin. v13 is N-API with prebuilds published in
  the npm tarball (Node 22 or newer), so no ABI-specific download is needed. `node-pty`
  1.1.0 still compiles on Linux, so installs need `make`, `g++`, and `python3`; Python 3.14
  needs npm 11.7 or newer. `npm run check:native` reports both modules and the toolchain.
- `@fastify/static` v10, `@fastify/websocket` v11, Fastify v5, zod v4. The spec named the
  plugins, not versions. Static v10 clears the path-traversal route-guard advisories;
  zod 4 clears the oversized-collection memory advisory and needed only the `ZodType`
  generic update in `settings.ts`.
- HTTP tests use a real listening socket instead of `app.inject()`. On Node 22.7,
  `light-my-request` does `require()` of an ESM-only `cookie` v2 and throws. That is a
  test-harness incompatibility, not a production path: `listen()` works.
- The SPA uses `@assistant-ui/react` 0.15.38 (the `useExternalStoreRuntime` era) with
  React 18, as the spec names. The 0.15 line still supports the external-store API and
  clears the transitive `nanoid` advisories. Tailwind stays v3, with PostCSS and
  autoprefixer wired through `postcss.config.js`. Vite 8 runs in the web workspace;
  both workspaces run Vitest 5.
- Server tests that run repo scripts use an async `runProcess` helper
  (`src/server/test/run-process.ts`). They forward Vitest's per-test abort signal, which
  kills the child process group on timeout, so the five-second default and the explicit
  30–60 s budgets for long cases stay enforceable without blocking the worker or
  orphaning children.
- Help diagrams use mermaid v12.3.0; its transitive KaTeX 0.18.10 clears the last low
  advisory (`GHSA-238p-pmpm-9mq7`). Mermaid 12 targets ES2024/Safari 17.4+, and
  `MermaidDiagram` falls back to the source code block when the lazy chunk or a render
  fails. The Help pages deliberately use v12's ELK layout and `neo` look; the first
  diagram loads the lazy ~1.5 MB ELK chunk behind the existing spinner, and later
  diagrams reuse it.
- The OpenCode adapter runs one process per turn instead of one long-lived child: the
  CLI is one-shot per message. `--session` carries continuity, `--standalone` isolates
  each turn's config, `--archived` keeps brain sessions out of the user's list, and
  `--auto` is the request-session permission posture (the KB session gets explicit deny
  rules).
- `APS_HARNESS` selects the process-default substrate; `APS_CLAUDE_BIN` and
  `APS_OPENCODE_BIN` point at each adapter. `APS_HARNESS_BIN` is the legacy fallback for
  the default adapter only. Startup logs one warning naming any `SBOX_*` variables still
  set (names only, never values); `APS_*` wins when both are present.
- `GET /api/models` adds `harness`, `supportsEffort`, and `defaultModel` alongside the
  spec's `models`/`source`/`effortLevels`, and accepts `harness`, `cellId`, or
  `requestId`, so the SPA can resolve the right catalog and tell when effort is inert.
- `GET /clarify` adds `active` alongside `started`/`transcript` so a reconnecting client
  knows whether a live turn can be reattached.
- `POST /clarify/send` marks the request started when it is the first message, even if
  `/clarify/start` was skipped.
- Sessions carry a scope (`request`, `kb`, or `master`) to the bundled `aps` MCP server via
  `APS_SESSION_SCOPE`. `__kb__` and `__master__` are reserved sessions with no request
  row; both are read-only, and the master gets board read tools. The internal
  `__summary__:<cellId>` generator also uses the read-only master scope but is not
  exposed as a chat.
- App settings live in an XDG config file, separate from the environment path config. The
  file is created on the first save; environment values still win for paths and ports.

## Not built yet

- Automatic finalize/index: the human still approves KB indexing. Per-cell review
  prompts can create draft CRs, but there is no hardcoded forger integration.
- No embeddings over the KB: search is literal terms ranked locally, with no semantic
  recall.
- Pricing maintenance at scale (bulk import, context tiers, non-USD currencies,
  per-turn applied-price audit). Advisory budget alerts, webhook/email/chat delivery,
  effective-dated estimates, daily usage rollups, and hard-cap cancellation are built.
- Automatic replay of a cap-stopped prompt and a per-event override audit ledger.
  Admission, in-flight cancellation, strict unknown-cost enforcement, time-boxed operator
  snoozes, and their read-only history are built.
- Fan-out to multiple Slack/Discord destinations per scope, per-scope routing for
  budget-alert webhook/email channels, interactive acknowledgement, and bot event routes.
  Webhook, email, and native Slack/Discord bot channels with per-cell routing, delivery
  history/resend, and failed-turn/master-error/scorecard-failure events with per-cell event
  routes and a configurable coalescing window are built.

## Route list

```text
GET    /health
GET    /api/docs
GET    /api/docs/:slug
GET    /api/docs/assets/*                 docs/screenshots only
GET    /api/requests?view=intake|state=…[&cellId=…]
GET    /api/requests/:id
POST   /api/requests
PATCH  /api/requests/:id
POST   /api/requests/:id/transition      {to}
POST   /api/requests/:id/drop
POST   /api/requests/:id/seen
POST   /api/requests/:id/clarify/start[?detach=1]        NDJSON or {started}
POST   /api/requests/:id/clarify/send     {text}[?detach=1] NDJSON or {started}
POST   /api/requests/:id/clarify/stop                    {stopped}
GET    /api/requests/:id/clarify/stream                 NDJSON or {active:false}
GET    /api/requests/:id/clarify
POST   /api/requests/:id/dispatch[?detach=1]             NDJSON or {started}
POST   /api/requests/:id/finalize[?detach=1]             NDJSON or {started}
POST   /api/requests/:id/index            {digest?,index?}
POST   /api/requests/index-all            {cellId?}
GET    /api/models?refresh=1
GET    /api/kb[?q=…&limit=…]
POST   /api/kb                            {requestId,title,content}
GET    /api/cells
GET    /api/cells/:id
GET    /api/cell-drafts/:id
PUT    /api/cell-drafts/:id
PATCH  /api/cell-drafts/:id
DELETE /api/cell-drafts/:id
POST   /api/cells                         {name, process?, masterIntervalMinutes?, maxConcurrent?, harness?, model?, effort?, monthlyBudgetUsd?, pauseOnExceeded?, pauseOnUnknownCost?}
PATCH  /api/cells/:id                     {name?, masterEnabled?, masterIntervalMinutes?, maxConcurrent?, harness?, model?, effort?, monthlyBudgetUsd?, pauseOnExceeded?, pauseOnUnknownCost?, process?}
DELETE /api/cells/:id
GET    /api/plugins
POST   /api/plugins                       {url,subdir?,name?}
DELETE /api/plugins/:name
GET    /api/commands
GET    /api/skills[?requestId=…]
GET    /api/config                        all blocks, path, and recovered-settings warnings
PATCH  /api/config                        {master?, summary?, usage?, retention?, budget?, notifications?:{webhook?,email?,slack?,discord?,events?}}
GET    /api/budgets                       statuses + unacknowledged alerts + active pauses + active overrides
GET    /api/budgets/overrides/history     read-only retained overrides; scope/cell/state/period filters + limit/offset
POST   /api/budgets/alerts/:id/ack
POST   /api/budgets/overrides             {scope, cellId?, minutes, note?}
DELETE /api/budgets/overrides/:id
GET    /api/notifications/status          per-channel/per-destination and per-event-kind queue/last-delivery state
GET    /api/notifications/deliveries      merged budget+event audit; source/kind/channel/status filters, limit/offset, canResend
POST   /api/notifications/deliveries/:id/resend  guarded resend for failed/skipped budget or event rows
POST   /api/notifications/webhook/test    synthetic test event; 400 without a URL, 502 on rejection
POST   /api/notifications/email/test      synthetic test email; 400 unconfigured, 502 on rejection
POST   /api/notifications/slack/test      synthetic chat test; optional channelId, 400/502
POST   /api/notifications/discord/test    synthetic chat test; optional channelId, 400/502
GET    /api/process
PATCH  /api/process                       {segments:[…]}
GET    /api/master/status[?cellId=…]
POST   /api/master/run?cellId=…
GET    /api/master/events?cellId=…&limit=…
GET    /api/summaries[?cellId=…&limit=…&since=…&until=…&before=…&beforeId=…]
GET    /api/summaries/latest-per-cell[?since=…&until=…]   one newest report per cell + hasOlder
GET    /api/summaries/feed[?limit=…&since=…&until=…&before=…&beforeId=…]
GET    /api/summaries/latest?cellId=…
POST   /api/summaries/run?cellId=…
GET    /api/summaries/status[?cellId=…]
GET    /api/usage[?cellId=…][&requestId=…][&from=…][&to=…][&bucket=hour|day][&limit=…]
GET    /api/pricing
POST   /api/pricing                       {model,effectiveFrom,rates,source,note?}
DELETE /api/pricing/:id
GET    /api/terminal                      {available, cwd, sessions, alive, exited, persistent, unavailableReason?}
GET    /api/terminals
POST   /api/terminals                     {cols?, rows?}
POST   /api/terminals/ensure              {cols?, rows?} -> {session, created, sessions}
DELETE /api/terminals/:id[?onlyIfUnattached=1]
GET    /ws/terminal?sessionId=…           PTY attach over WebSocket
```

Every request's raw `Host` must match the exact allowlist, so unknown names get
`403 forbidden_host` even on `/health`, the SPA, and `/assets/*`. Every `/api/*` request
and `/ws*` upgrade with a foreign browser `Origin` is also rejected with `403`; a missing
`Origin` (non-browser client) is allowed. `/health`, `/`, `/assets/*`, and the SPA
fallback are public, as is every `/api/*` route and `/ws*` upgrade: the orchestration
layer does not authenticate operators (D160). The tunnel/SSO in front of the loopback
port is the audience gate.

`__kb__` (knowledge base) and `__master__` (cell master) use the same clarify routes as
reserved sessions with no request row.
