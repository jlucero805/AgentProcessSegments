# Rebuild decisions

Rationale for choices made while rebuilding from `docs/01-system-spec.md`. Each entry
records the context, the choice, and what it costs. The original design's D1 to D41 are
not reproduced; this file covers only decisions this rebuild made.

## D1. better-sqlite3 v11 instead of the v9 pin (superseded by v13)

**Context.** The spec pins v9 because v11 required Node 22 and a newer glibc on the
original build machine. This machine runs Node 22.7.

**Decision.** Use v11 and verify it before writing any source, by opening `:memory:`
and running a query.

**Cost.** If the brain is later deployed onto an older Node, the pin has to come back.
The data model and SQL are unchanged either way.

**Superseded (v13).** v11 has no Node 24 prebuild and `prebuild-install` is deprecated, so
every install on a current host downloaded nothing and compiled through `node-gyp`; on a
Python 3.14 host that only works with node-gyp 11.5 or newer. v13 is the N-API line: it
publishes prebuilds for the supported platforms inside the npm tarball and needs no
install script. The cost is a Node 22 floor (`engines.node: ">=22"`, matching this repo's
22.13 requirement), SQLite 3.54, and one wrinkle: `npm ci` still runs npm's implicit
`node-gyp rebuild` for it because the lock-derived manifest lacks `gypfile: false`, so the
Linux build toolchain stays a prerequisite and `npm run check:native` checks it.

## D2. Fastify 5 with its current plugin majors

**Context.** The spec names `fastify`, `@fastify/static`, and `@fastify/websocket` but no
versions.

**Decision.** Fastify 5, static v10, websocket v11.

**Cost.** Route code is written against v5 types. A v4 deployment would need the error
handler and websocket registration revisited. Static v10 is the first major that clears
the path-traversal and route-guard advisories; the `root` plus `sendFile` usage here is
unchanged.

## D3. An `AgentHarness` seam instead of calling `spawn` from the engine

**Context.** No `claude` binary existed on the rebuild machine, and the operator wants
the agent substrate swappable, so an engine that spawns one CLI directly is both
untestable and closed.

**Decision.** The engine takes an `AgentHarness`: prepare a session config, spawn a
process, create its parser, and probe its models. Production registers `claude`
(default) and `opencode`; tests use `FakeHarness`, which records session prep and lets a
test emit lines and exits by hand.

**Cost.** One indirection and a harness-specific parser. In exchange the turn lifecycle,
idempotency, status transitions, resume, and error paths are covered without a real CLI,
and a new substrate is a single adapter.

## D4. The stream parser is pure

**Context.** The wire contract is the highest-risk part of the system and the hardest to
observe when the CLI is missing.

**Decision.** `TurnParser` consumes one line, mutates only its own state, and returns
events. No process, no disk, no clock beyond `Date.now()` on transcript entries.

**Cost.** The engine has to route lines and persist transcripts itself. The parser is
now covered against fixtures for deltas, duplicate text, tool cards, capped output, and
errors.

## D5. HTTP tests use a real socket, not `app.inject()`

**Context.** On Node 22.7, `light-my-request` (behind `inject`) does `require()` on
ESM-only `cookie` v2 and throws. Node 22.12 added `require(esm)`.

**Decision.** Tests `listen({port: 0})` and use `fetch`.

**Cost.** Slightly slower tests, and one NDJSON test that has to parse a raw body. In
exchange the tests exercise the same path production does.

## D6. Buffered turns that drop on completion

**Context.** The SPA reattaches to `/clarify/stream` on mount, and the spec requires
replay without a post-completion replay.

**Decision.** `LiveTurn` buffers every event and broadcasts to subscribers. `attach()`
replays the buffer, then subscribes. The turn is deleted from the map when it finishes,
so `hasLive()` is false and `attach()` returns false afterwards.

**Cost.** A client that mounts after a turn ends gets nothing from the stream and must
read the snapshot. That is the documented behavior, not an accident.

## D7. Worktrees per request, scratch fallback, branch kept on removal

**Context.** Two requests must never write the same tree, but a request without a target
repo still needs a cwd.

**Decision.** `ensureWorktree` returns an isolated checkout on `aps/<id>` when it can,
and the scratch workdir when there is no repo or git fails. When only a legacy
`sbox/<id>` branch exists, it reuses that branch unchanged instead of creating the new
prefix, and an existing checkout reports the branch it is actually on. `removeWorktree`
removes the checkout and keeps the branch.

**Cost.** The branch and its commits outlive the request by design. Legacy
`sbox/<id>` branches may coexist with new `aps/<id>` branches until the request becomes
terminal. A terminal transition then retires the legacy ref after `dispose` removes the
worktree, and a startup/hourly sweep catches older terminal rows; `npm run
migrate:branches` remains the dry-run/manual recovery command. Both paths rename a lone
legacy ref, delete it only when it is already contained in `aps/<id>`, and rewrite the
terminal request's stored branch without touching `updated_at` (which would reorder
history and reset the master's idle clock). Non-terminal requests, checked-out branches,
and diverged pairs are always skipped. Orphan `sbox/*` refs are reported but kept by
default; `--prune-orphans` archives their tips under `refs/sbox-pruned/` and then deletes
the branch, and a ref whose id still has any request row is never treated as an orphan.
A human resolves a diverged pair because committing to either disposition could
lose work.

## D8. The user turn is pushed into the parser's transcript

**Context.** Found while writing tests. The parser is seeded from disk before the turn's
user message is appended, so the final saved transcript dropped the human's message.

**Decision.** After appending the user message to disk, the engine also pushes it onto
the parser's in-memory transcript.

**Cost.** Two writes of the same fact. The test asserts both text messages survive, so a
regression shows up.

## D9. Plugin sources accept a local path

**Context.** The spec allows only `http(s)`, `git`, and `ssh`. Tests need a real clone,
and local plugin development is the common case.

**Decision.** Also accept an existing local directory. The source is always one argv
element to `git clone`, a leading dash is refused so it cannot be read as an option, and
newlines are refused. Installed names must match a slug pattern.

**Cost.** A local path can name any directory the user can read. It still cannot escape
the plugin root on install, because `subdir` is resolved and checked against the clone.

## D10. `index_to_kb` stores, it does not finish

**Context.** The spec lists `index_to_kb` as a request tool but also makes finalize a
human action through `POST /index`.

**Decision.** The tool resolves the request title and writes a KB entry. It never
transitions state.

**Cost.** The agent cannot finish its own request. That is the conservative reading of
the workflow, where "Index and finalize" belongs to the human.

## D11. User MCP servers are merged into the generated session config

**Context.** The spec says request sessions get the user's MCP servers, but the engine
passes `--strict-mcp-config` with a generated file. The merge was deferred until the CLI
contract could be read.

**Decision.** Merge definitions into every request session, never the read-only KB
session. Claude reads user and local scopes from `~/.claude.json` plus project
`<cwd>/.mcp.json`, adds them to `mcp-config.json`, and allows each server with
`mcp__<server>__*` (the CLI's wildcard rule). Scope precedence is local > project >
user, as the CLI documents it: the highest-precedence entry replaces the others whole,
and the reserved-key warning names the winning file and scope (`user`, `project`, or
`local`). OpenCode reads both `opencode.json` and `opencode.jsonc` from the global config
directory as JSONC (comments, trailing commas, and a leading BOM are accepted) and merges
their `mcp` entries into the generated `OPENCODE_CONFIG_DIR/opencode.json`; `--auto`
makes them callable. Project and ancestor config files are disabled with
`OPENCODE_CONFIG_PROJECT_DISABLE=1`, so a checked-in `opencode.json(c)` or `.opencode`
file cannot replace the reserved `aps` server or add servers, plugins, skills, agents, or
permissions. A project config file found at the session cwd or an ancestor is named once
on stderr by path only when it is ignored; a directory or other non-file entry with one
of those names is skipped, and the walk continues upward. JSON5 syntax is not accepted,
and the generated file stays strict JSON.

**Cost.** Claude's definition files are private storage, not a documented API, so a CLI
change can break the read. The wildcard rules are verified from the CLI's own strings
but not yet from a live Claude turn; OpenCode's path is verified end to end.

## D12. Infrastructure names generalized before publishing

**Context.** The repo is public, and the spec names internal agent builds, auth
providers, a tunnel domain, and a pipeline product.

**Decision.** Commit a scrubbed spec. Replace those with neutral descriptions and keep
every technical contract intact.

**Cost.** The public spec no longer says exactly which internal build the author used.
Anyone with the original can diff.

## D13. Shutdown force-closes connections

**Context.** Found by the stdio smoke script: after the MCP client closed, the brain
stayed alive on SIGTERM because a keep-alive socket pinned `app.close()`. The same would
happen to Ctrl-C with an open SPA websocket.

**Decision.** On shutdown, start `app.close()`, call `server.closeAllConnections()`, and
arm a three-second unref'd timer that exits regardless. The smoke script now asserts the
process exits on SIGTERM.

**Cost.** An in-flight NDJSON turn is cut at shutdown rather than drained. Shutdown is
already the end of service, and the transcript on disk is what survives.

## D14. The SPA uses assistant-ui 0.15.38 with React 18

**Context.** The spec names React 18 and `useExternalStoreRuntime`. An earlier pass
pinned the 0.10 line while 0.15 was new. The 0.10 line also pulled a vulnerable
`nanoid` range; 0.15.38 resolves `nanoid` 6.

**Decision.** Use `@assistant-ui/react` 0.15.38 with React 18. The external-store
runtime and primitives used by `runtime.ts` and `Thread.tsx` still compile and the web
suite passes, and 0.15 ships zod 4. Keep Tailwind v3 with PostCSS and autoprefixer;
Vite 8 runs in the web workspace and both workspaces run Vitest 5.

**Cost.** React 19 remains deferred.

## D15. A systemd user unit on the VPS

**Context.** The spec ran the brain as a background process with manual restarts. The
operator wants it on a VPS as a systemd service, on a host that already uses
herdr-core for interactive terminals.

**Decision.** Ship a systemd user unit (`deploy/agent-process-segments.service`) and a runbook
(`deploy/vps.md`), with `loginctl enable-linger` for boot. A user unit keeps the
`claude` login, git config, and ssh keys of the account that owns the clone, and keeps
the brain in its own cgroup instead of inside a herdr pane. The system-wide variant is
documented for multi-user hosts.

**Cost.** A fresh machine needs the linger step and a reachable user manager; a host
without systemd (a plain container) runs the foreground command instead. The unit binds
loopback only, so remote access still needs the tunnel.

## D16. The OpenCode adapter is one-shot per turn

**Context.** `claude -p` accepts a stream-json conversation on stdin, but
`opencode run` takes one message per invocation.

**Decision.** Spawn `opencode run --format json --auto --standalone --archived` per turn.
Parse `text`, `tool_use`, `step_finish`, and `error`; capture the `ses_…` id and pass
`--session` next turn. `--standalone` gives each turn a private server.
`OPENCODE_CONFIG_DIR` points at the generated per-request config, and the child sets
`OPENCODE_CONFIG_PROJECT_DISABLE=1`, so OpenCode does not load project or ancestor
`opencode.json(c)`/`.opencode` config above it; user settings come from the global config
directory the harness merges. The child environment strips `OPENCODE_CONFIG` and
`OPENCODE_CONFIG_CONTENT` before spawn: OpenCode layers both above that generated config,
where an inline value could replace the bundled `aps` server or a read-only deny rule. A
non-empty variable is named once on stderr and ignored, without its value. A project or
ancestor config found at the session cwd is also named once on stderr by path only.
`PWD` is pinned to the session cwd because OpenCode resolves the project root from it.
`--archived` keeps brain sessions out of the user's session list, and resume still works.
KB sessions get explicit deny permissions instead of a tool allowlist.

**Cost.** A server start per turn (roughly a second) and no long-lived child. Session
continuity still survives a brain restart because the session id lives in `session.json`
and on OpenCode's disk.

## D17. Plugin assets are mapped into OpenCode's config

**Context.** Plugins install Claude-style `commands/**/*.md` and `skills/*/SKILL.md`.
Claude consumes them with `--plugin-dir`; OpenCode has no equivalent flag but does have
`commands` templates and `skills` paths in its config.

**Decision.** On request sessions, read installed plugin dirs and add each command body
as an OpenCode `commands` template (plugin-prefixed name) and each skill folder to
`skills`. Skills also get a thin command template so the SPA slash menu works. KB
sessions exclude plugins.

**Cost.** Plugin content is copied into the generated config on every session (small, and
it keeps a request reproducible), and a malformed command markdown is skipped rather than
reported. Command keys keep `plugin:name`, matching `/api/commands`.

## D18. The model endpoint reports harness capabilities

**Context.** Effort is a Claude CLI flag; OpenCode has no equivalent, and the SPA was
offering a control that did nothing.

**Decision.** Add `harness` and `supportsEffort` to `/api/models` (additive), show the
harness in the drawer, and render Effort as inert with a hint when unsupported.

**Cost.** Two additive fields beyond the spec DTO; clients that ignore them are
unchanged.

## D19. KB search ranks literal term matches

**Context.** The KB has no embeddings; search was one LIKE, ordered by recency, so a
query with several words required the exact phrase.

**Decision.** Split the query on whitespace and require every term with escaped `LIKE`
(`%` and `_` stay literal). Rank the matches locally: a phrase hit in the title scores
6, a title term hit 3, body hits 1, and recency breaks ties. Candidate rows are capped
at 1000.

**Cost.** No semantic recall, and a space-separated query is now AND of terms rather
than one phrase. No new dependency or index.

## D20. Mobile shell, URL route state, and live-turn snapshots

**Context.** The SPA is mobile-first, a reload used to lose the open request, and a live
turn had to be reattached without a second turn.

**Decision.** Below `md`, the sidebar is off-canvas behind a hamburger and the board is a
horizontal snap scroller. The page, cell, and open request live in the query string and
are written with `replaceState`. `GET /clarify` returns `active` beside the transcript;
the chat always hydrates the snapshot, attaches when active, shows a working indicator,
and streams text. The first `send` marks a request started.

**Cost.** Query-string state is per tab and does not create back-button history; the
drawer is not deep-linked across tools. The `active` field and `send` behavior are
additive.

## D21. App settings live in XDG, not the repository

**Context.** The master cadence, thresholds, and prompt must be operator-editable, while
`config.ts` is environment-driven and owns paths, ports, and the harness.

**Decision.** Store app settings in
`$XDG_CONFIG_HOME/agent-process-segments/config.json` (override `APS_CONFIG`). Validate with a
zod schema, strip unknown keys, write atomically, fall back to defaults with a warning
for invalid files, and expose `GET/PATCH /api/config` plus a Config page. The file is
created on the first save. On load, each present block is merged field-wise over its
defaults, so an older or partial block keeps its saved fields and gains new defaults;
only invalid values trigger the full-default fallback.

**Cost.** A second configuration surface. Invalid files silently use defaults until an
operator saves a valid patch; the path is shown on the page so it is discoverable.

## D22. Cell masters are a deterministic, marker-based scheduler

**Context.** The operator wants each cell reviewed on a cadence, with stalled
implementation sessions prodded to record decisions and keep moving, and completed work
moved to Review.

**Decision.** A server-side scheduler runs a master cycle (default every 5 minutes).
Each enabled cell's selected queue is filtered to idle requests older than the idle
threshold and not prodded within the interval. Requests without a cell have no master.
The
prod is an ordinary `engine.send` turn using the configured prompt. If the reply contains
`READY FOR REVIEW` and auto-review is on, the request moves `dispatch → review`. Every
prod/review/cycle/skip is stored in `master_events`; status, history, and a manual run are
exposed, and the Config page owns the policy and per-cell switches.

**Cost.** Turns run inside the cell’s concurrency budget, so a hung turn can still hold
one slot until it finishes. D27 later made cadence and policy per cell, D41 made the
selected batch concurrent, and D42 removed unassigned work from the master entirely. The
review move relies on the marker rather than an LLM judgment. Prods are ordinary agent
turns, so they cost tokens.

## D23. Chat queue is client-side; stop keeps the session

**Context.** A turn can take minutes. The operator wants to compose while it runs, cut it
short deliberately, and interject without losing the conversation.

**Decision.** Queue messages in the SPA per request under `aps-queue:<requestId>` and
drain them in order when the turn ends. A queue written before the rename under
`sbox-queue:<requestId>` is adopted once on load, copied to the new key, then deleted; the
new key is authoritative whenever it exists (even when malformed), so a drained or
stopped queue cannot resurrect from the legacy key. `POST /clarify/stop` marks the turn
cancelled, kills the child (SIGTERM then SIGKILL), lets `finishTurn` save the partial
transcript, and leaves `session.json` alone so the next message resumes. Stop clears the
queue; the client shows "Stopped. You can interject." The clear is optimistic: the client
drops the queue and its claims before the stop POST resolves, so a rejected stop still
discards the queued messages because Stop is an explicit destructive action. A failed POST
does not prove the child died, so the client stays attached to the still-live turn and
reports the failure through `onError` and the inline error banner. A stop that never
resolves is bounded by the 4 s fallback.

A queue restored from storage is held until `GET /clarify` reports whether a turn is
live. If one is, the queue waits for that turn's `done` and then drains; if the snapshot
fails, the queue stays queued and persisted until a later snapshot succeeds. A send that
races a turn already running is refused by `POST /clarify/send` with
`409 turn_active`; the client puts the text back at the front of the queue, reattaches,
and retries after `done` instead of dropping it.

Two tabs can see the same queue, so a drain claims an item before sending it: the client
removes the first entry from `aps-queue:<id>` inside an exclusive Web Lock named
`aps-queue-lock:<id>`, and only the tab that claimed it sends. Appends, front requeues,
and clears take the same lock, and every tab mirrors the queue through `storage` events.
The guarantee needs Web Locks, which browsers expose only in a secure context (localhost
or HTTPS); without it the queue still drains inside one tab but two tabs can deliver the
same item twice. Storage failures are not fatal: the tab keeps its in-memory queue and
keeps draining it.

A claim is journaled so a tab crash does not lose the message. Every outbound message is
journaled under `aps-queue-inflight:<id>` before its POST starts. A queue drain writes
`{id, text, claimedAt, kind: "queue"}` before removing the head from `aps-queue:<id>`,
inside the same lock. A direct composer send writes
`{id, text, claimedAt, kind: "direct"}` without touching the queue and without waiting
for a snapshot. Records written before the discriminator existed are read as queue
claims. The marker is cleared when the send is proven accepted (the first NDJSON event
or a completed stream), when `409 turn_active` puts the text back at the front, when
another definitive 4xx rejects it, and when Stop, Clear, or a spend-cap pause empties the
queue; a transport error or 5xx before acceptance keeps it for retry. On mount the client
reconciles leftovers against `GET /clarify`: a persisted `you` text entry with the same
text and `ts >= claimedAt` proves delivery, otherwise the text is prepended in claim
order and drained normally. Queue claims settle first, then direct claims are prepended
ahead of them. When the snapshot reports a live turn, proven claims are dropped at once
and the rest wait for `done`; draining stays paused until reconciliation finishes. A
marker whose text is still at the queue head never completed its removal, so it is
dropped instead of queued twice. Claims for a send this tab is still POSTing are skipped,
so a stray `done` or a hydrate racing an early send cannot requeue a live message.
Reconciliation is best-effort: a tab that mounts in the brief window between another
tab's marker write and its POST can requeue the same text, and the `ts` comparison
assumes the browser and server clocks are close. When delivery cannot be proven the
client prefers a duplicate over losing the message. Markers use the same in-memory
fallback as the queue, so a browser that cannot write localStorage has no crash
recovery.

**Cost.** The queue is per browser — shared by its tabs, but not visible to other clients
or the server. A stop
is best-effort: the process can take a moment to die, and the transcript is whatever the
parser had flushed. Migration is best-effort too: a tab still running the old bundle can
recreate the legacy key after migration, and that queue is adopted again only when the
new key is absent.

## D24. One thread across segments; a scoped master chat

**Context.** The drawer only chatted during clarify, while the operator wants one thread
to interject at any workflow step and also wants to talk to the cell master.

**Decision.** Render the same `ClarifyChat` for every non-terminal state; terminal states
show a read-only transcript. Add a session `scope` (`request`, `kb`, `master`) to the
harness contract and pass it to the MCP server as `APS_SESSION_SCOPE`. The master is a
reserved `__master__` session with `MASTER_TOOLS` (board and KB reads only). The
scheduler appends prod/review/cycle/skip notes to that transcript without a model turn,
and the Config page embeds the chat under the activity log.

**Cost.** The master chat is advisory: it cannot prod, transition, or write config. Notes
are agent-role transcript rows and can interleave with a live master reply. The scope
env is one more wire detail in both harness adapters.

## D25. The SPA imports the pure server contract

**Context.** The web duplicated the workflow table, request/master/plugin shapes, and
event types; the state-machine test called itself a mirror of the server table.

**Decision.** Move master/plugin shapes into pure server modules and have
`src/web/src/types.ts` type-import those modules plus `domain/request` and
`clarify/models`. Keep the server modules free of Node imports so Vite can bundle them.
`settings.ts` checks its zod schema against the shared `MasterConfig`.

**Cost.** The SPA build now includes a few server source files, and the server modules
are constrained to stay pure. A shared workspace package is the cleaner packaging if a
third consumer appears.

## D26. Detached workflow kicks

**Context.** Dragging a board card to Plan/Implement/Finalize awaited the NDJSON turn
before refreshing the board, so a long turn froze the interaction.

**Decision.** `POST /clarify/start`, `/dispatch`, and `/finalize` accept `?detach=1`:
they create the turn and return `{started:true}` immediately. The board uses that path
and the chat reattaches through `GET /clarify` plus `/clarify/stream`.

**Cost.** A detached kick does not surface agent text in the workflow card; the unified
thread is the place to watch it. Callers that want the stream keep the default route.

## D27. Process segments are persisted data

**Context.** The master only knew how to prod stalled implementation work. Operators
want to configure every segment and expand the cron loop to start planning, implement,
review, create follow-ups, and advance on rules.

**Decision.** Store six ordered segments in
`$XDG_CONFIG_HOME/agent-process-segments/process.json` (`APS_PROCESS` overrides) as the global
default. A cell can store a full copy of the same shape in `cells.process_json`; its
master uses that policy, while cells without one inherit the global default. Each cell
also has `master_interval_minutes` (null inherits the global cadence), its own timer, and
its own reserved chat session (`__master__:<cellId>`). Each segment has a label, purpose,
enabled flag, idle threshold, per-cycle cap, prompt, exact ready marker, legal target
state, and follow-up marker. The master evaluates enabled schedulable segments by
pipeline position from right to left (`merge` first, `intake` last), not in stored array
order, so finishing work is not starved by a backlog of planning. Finalize is manual-only
and never scheduled, whatever its stored `enabled` flag says. `intake` uses
`engine.start`; other segments use `engine.send` with the configured prompt. A marker
advances only through a legal transition. `intake` and `finalize` cannot auto-advance.
Follow-up lines create requests in the same cell and are deduplicated per source request
in `master_events`.

**Cost.** A missing global file falls back to a policy derived from the legacy master
fields. Cell policies are snapshots, so changing the global template does not rewrite
existing cells. Each enabled cell has its own timer and cycle; a cell has at most one
dispatch cycle in flight, and a tick during an active cycle is skipped and retried on
the next cadence. Background turns from a completed dispatch may still be running.
Prompts cost tokens when segments are enabled.

## D28. The cell master has its own detail

**Context.** The master was a section inside Config. The operator wants to watch what
the cron is doing, see the prompt it uses, and chat with it as a first-class object.

**Decision.** Add a `Cell master` button above `+ New request`. It opens a dedicated
drawer with status, the cell’s own ticker/last/next run, the enabled segment loop and
prompts, filtered activity, and the cell’s `__master__:<cellId>` chat. The control is
only available when a cell is selected; `?master=1` restores the drawer only with a
`cell` query. Config remains the editor; the drawer is the observability surface.

**Cost.** The drawer polls status and events every 10 seconds while open. Each cell’s
chat is separate; there is no global chat for unassigned work. The chat remains
read-only/advisory. D42 later removed the no-cell view.

## D29. The desktop terminal is a direct PTY

**Context.** The operator does not want to switch apps for occasional shell work. The
browser terminal must not share state, cwd, or the process with a harness agent session.

**Decision.** Add a desktop-only **Terminal** action. A server-owned `node-pty` session
runs in `APS_TERMINAL_CWD` (default: the brain’s cwd), with xterm.js in the SPA. Hiding
the panel or closing the WebSocket **detaches**; the shell and up to 200 KB of scrollback
remain and are reattached on reopen. The session strip lists every shell with a status
dot and an explicit close that kills it. Up to four sessions exist at once.
`APS_TERMINAL=0` disables creation and `APS_TERMINAL_CWD` moves the start directory.

**Cost.** A direct shell is more powerful than the agent tools. The route has no
in-process user auth today; `/api` and `/ws/terminal` check the raw `Host` against the
exact allowlist and reject a foreign browser origin. There is no in-process operator
auth (D160); the brain must stay loopback-only or behind an authenticated tunnel (a
non-loopback bind needs `APS_ALLOW_REMOTE_BIND=1`). The UI hides the action below `md`,
but the session API remains reachable.

## D30. Per-cell concurrency and model defaults

**Context.** Prodding every stalled request in a cell can start too many agent processes
and exhaust memory. Operators also want a cell-level model/difficulty policy rather than
setting it on every request.

**Decision.** Cells store `max_concurrent` (default 3), `model`, and `effort`. The master
counts requests in `working` state for the cell and stops starting new turns once the cap
is reached; it records a `skip`/cycle event and a master-chat note. The engine resolves a
turn’s model/effort from the request first, then the cell defaults. A per-cell master
chat also inherits the cell defaults.

**Cost.** Concurrency is per cell; unassigned requests have no master and consume no
master slot. Changing a cell model affects the next spawned turn, not a child that is
already running. Usage tracking records the resolved model on each completed turn; see
`docs/09-backlog.md` for retention, budget, and pricing-maintenance follow-ups.

## D31. Persist only errors, through one sink

**Context.** Debugging needs durable failure context, but retaining every log/transcript
wastes space and can capture sensitive content.

**Decision.** Add an error-only `ErrorLogger` that appends one JSON record per explicit
failure to `$XDG_STATE_HOME/agent-process-segments/errors.log` (`APS_ERROR_LOG`,
`APS_ERROR_LOG_MAX_BYTES`), size-rotated to `.1`. Inject it as `ErrorSink` into startup,
stores, engine, master service/scheduler, HTTP 5xx handling, and terminal open. Expected
4xx responses, normal lifecycle logs, prompts, transcripts, bodies, and tokens are not
written. The logger swallows its own failures so logging can never break a request.

**Cost.** Only one rotated backup and a small context schema. Debugging relies on stable
`source` names (`engine.turn`, `master.cycle`, etc.); adding a new persistent log line
requires an explicit error path and the documented context rules.

## D32. Slash skills are discovered and invoked as prompt text

**Context.** The chat slash menu only listed installed plugin commands. Operators expect
`/` to show available agent skills (for example `poteto-mode`), not just plugin commands.

**Decision.** Add `SkillCatalog`, which scans the standard OpenCode/Claude compatibility
directories plus project ancestors, and per-request target repos/worktrees via
`GET /api/skills?requestId=…`. The SPA merges skills into `/api/commands` with a `skill`
badge. Sending a skill label translates to `Use the <name> skill now and follow its
instructions.` because skills are model-invoked, not CLI commands; plugin commands remain
raw slash commands.

**Cost.** Discovery is a directory walk on each fetch; no cache yet. A skill that is only
visible inside a request’s target repo appears in that request’s chat, not the global KB
or master chat menu.

## D33. Optional Merge segment and per-segment concurrency

**Context.** Cells sometimes need a step after Review that cannot safely run in parallel:
a single merger rebases, tests, and pushes one request at a time to avoid conflicts. The
cell creation wizard also needs a way to build that policy conversationally.

**Decision.** Add a built-in `merge` state and optional segment between Review and
Finalize, plus `maxConcurrent` on every segment. The master enforces the cell cap first,
then a segment cap for working requests in that state. Merge defaults to
`maxConcurrent: 1`, `maxPerCycle: 10`, `READY TO FINALIZE`, and advances to Finalize.
The wizard keeps a server-side draft per modal. Its `__setup__:<draftId>` chat gets
draft read/update plus `Read`, so the agent can edit segments, prompts, markers, and
limits without touring the board/KB; the form refreshes on turn completion and the draft
is discarded on close.

**Cost.** Existing five-segment process files are upgraded by inserting a disabled Merge
segment, and missing `maxConcurrent` fields default to null. The board now has a Merge
column even when no cell enables it; it is empty by default. Segment limits are additive
to the cell cap, not a replacement.

## D34. Help docs are a manifest over the repo

**Context.** The SPA ships beside `docs/`, but a phone on the tailnet had to open GitHub to
read a guide. Hand-copying the Markdown into the bundle would drift immediately.

**Decision.** Serve the repo files through an explicit manifest in
`src/server/src/docs/manifest.ts`, read by `src/server/src/docs/service.ts`. The
`GET /api/docs` route returns the ordered manifest, `GET /api/docs/:slug` reads one entry,
and `GET /api/docs/assets/*` serves only `docs/screenshots/**`. Slugs never become
filesystem paths; unknown or traversal-shaped slugs are 404s. The SPA renders Markdown
with the existing `react-markdown` dependency and rewrites in-repo links to `?help=<slug>`
deep links.

**Cost.** Adding a page takes a manifest line and a restart. The overlay reads files at
request time, so a missing `docs/` directory yields an empty manifest and a graceful
unavailable state. `APS_DOCS_DIR` must point at the clone's docs on deploy.

## D35. Turn and tool waits are bounded

**Context.** A harness child can stay alive while producing no stdout, and a setup turn
can call the brain through MCP with no deadline. Both look like an eternal “Agent is
working…” in the wizard, and neither writes an error because nothing has failed yet.

**Decision.** Apply three bounded waits. The engine arms a per-turn watchdog
(`APS_TURN_TIMEOUT_MS`, default ten minutes; later raised to thirty minutes by D163) that
emits an error, kills the child, writes `engine.timeout`, and finishes with `done` even if
the harness is still inside `prepare()`. The MCP client races every brain call against
`APS_MCP_TIMEOUT_MS` (default 15 seconds) and returns an `isError` tool result. The cell
wizard gives draft sync five seconds and renders an inline error with Retry instead of an
indefinite spinner; chat transport errors also get an inline retry.

**Cost.** A genuinely slow turn must raise the timeout; the default is intentionally
long. Captured stderr is capped to the last 20 lines and included in the exit/timeout
error and its log context. A timed-out turn is marked cancelled so the stream does not
receive the same error twice.

## D36. Setup chat must not interview through an interactive tool

**Context.** The first setup seed read like a task list: “Ask about the repository, risk
posture, review/merge policy, concurrency, and follow-ups.” On OpenCode the model obeyed
by calling the interactive `question` tool and then touring the board/KB. `opencode run`
is non-interactive; the question has no client, so the turn stalls or spends minutes
gathering context while the operator sees no reply.

**Decision.** Two changes. The seed now says the chat is non-interactive, answers simple
messages directly, asks at most one or two plain-text questions only when the answer
changes the configuration, and uses draft tools only when it needs the draft. The OpenCode
adapter denies `question` in every brain session, including request sessions, so the
non-interactive tool cannot be selected regardless of the harness prompt.

**Cost.** The setup assistant will sometimes make a reasonable assumption instead of
asking a follow-up, and the operator may need to correct it. That is preferable to a
chat that appears dead. An interactive question UI would need a separate client protocol
and is not part of this harness.

## D37. NDJSON POST bodies are JSON at the transport layer

**Context.** Streaming chat actions use `streamNdjson` rather than the ordinary JSON
request helper. It forwarded `body` without a `content-type` header. Browsers send a
string body as `text/plain`; Fastify parsed it as a string and rejected every chat send
with `Expected object, received string`. The setup chat therefore never got a message
into the engine, and the retry button replayed exactly the same invalid request.

**Decision.** `streamNdjson` adds `content-type: application/json` whenever a body is
present, unless the caller already set a content type. The API test asserts the header.

**Cost.** None; it matches the ordinary JSON client. Chat and control streams now share
the same validation path instead of hiding a browser-only content-type mismatch.

## D38. Give the setup model the flow contract, not a puzzle

**Context.** A setup request burned ten minutes replaying invalid `intake.advanceTo`
guesses. The validator correctly rejected `plan` and `clarify`, but the model had no
compact statement of the special cases, so it probed different targets. The intake prompt
was also silently ignored by the master, which made a simple “repo identity” request
look unsolvable.

**Decision.** Export a short `SEGMENT_FLOW_GUIDE` and include it in the setup seed prompt
and in the `update_cell_draft` tool description. If the draft update is rejected, the MCP
tool returns the same guide alongside the validation error. Setup sessions now expose only
`get_cell_draft` and `update_cell_draft` (plus `Read`) and no board/KB tools. A new
`segmentUpdates` patch lets the model send only the segments it changes; the server merges
and validates the full process. An enabled intake segment passes its prompt into the first
clarification turn.

**Cost.** The setup prompt is longer, and intake prompts now affect the first turn instead
of being ignored. That is the intended behavior: operators can put repo identity and
standing autonomy instructions there. The safe flow guide omits rarely used state-machine
edges such as Review→Clarify; those remain valid for hand editing but are not advertised
to the setup model.

## D39. Setup is direct, incremental, and uses the fast default model

**Context.** OpenCode fell back to its slow free default, and every harness call went
through the opaque Code Mode `execute` tool. A simple setup turn could take minutes with
no visible intermediate work.

**Decision.** Add a brain-level `APS_DEFAULT_MODEL`; when the harness is OpenCode it
defaults to `opencode-go/deepseek-v4.1-flash`. Requests and cells still override it, and
`GET /api/models` exposes the default so the wizard can show it. Set `codemode: false` on
the bundled `aps` MCP server so tools are called directly and appear as tool cards. The setup
prompt asks for one segment per update, and the chat refreshes the structured form after
every successful `update_cell_draft` tool result. The running bar shows elapsed seconds
and the last tool.

**Cost.** Setup may make several small model/tool round trips instead of one large update,
but each is visible and the form changes as it goes. A missing default model id must be
overridden with `APS_DEFAULT_MODEL` or an empty string on other providers.

## D40. Bounded master selection instead of whole-board cycles

**Context.** A cycle enumerated every request in every enabled segment, then skipped most
of them. A real run logged `28 queued, 27 skipped` for one turn, and the same material was
posted into the cell-master chat, growing its context without adding useful decisions.

**Decision.** Select candidates before running turns. A cell uses its spare concurrency
(`maxConcurrent` minus working requests) as the cycle budget, fills it from the latest
segment backwards, and takes the oldest request by `created_at` inside each segment. Only
the selected requests are prodded and noted. `dispatch` now means “selected this cycle”,
and the UI labels it that way. Per-segment `maxPerCycle` and `maxConcurrent` still apply
while selecting.

**Cost.** A tick no longer drains the whole board; work beyond the budget waits for the
next tick. A cell with many ineligible oldest requests may still scan past them to fill
its budget, but nothing beyond the budget is run or posted. The deterministic scheduler
remains the promotion owner; no MCP promotion tool was added, because the master chat is
advisory and does not call tools to prod.

## D41. Cell master prods the selected batch concurrently

**Context.** The master selected up to the cell’s spare concurrency but then awaited each
turn sequentially. A slow turn delayed every other selected request in the same cycle,
even though the cell had capacity for them.

**Decision.** `runBucket` starts all selected candidates with `Promise.all`, records the
prod immediately, and returns without waiting for the turns. Completion handling —
transcript read, follow-ups, and marker advancement — runs in a background promise per
candidate and mutates the cycle’s result/event history as it finishes. Selection already
bounds the batch by the cell’s spare concurrency and each segment’s
`maxPerCycle`/`maxConcurrent`; segment selection counts candidates already chosen for the
batch, so a merge segment capped at one worker contributes only one request. Different
cells remain independent scheduler keys; manual runs are per cell.

**Cost.** The scheduler’s “running” flag now means “dispatching”, not “waiting for agents”.
Several model turns can be live at once, using more provider throughput and tokens; the
next tick refills only the capacity reported by `countWorking`. Background completion
failures are logged and recorded as skip events, but the original cycle response has
already returned. A segment cap of one still serializes merge work as intended.

## D42. Scorecards use a dedicated read-only session and derived facts

**Context.** Operators need a periodic report of what happened on a cell without reading
every ticket or transcript. Reusing `__master__:<cellId>` for generation would let a
six-hourly model turn collide with a human message in the master chat, and it would mix
long reports into the scheduler's activity notes. The database has request timestamps
and `master_events`, but no general transition history, so some terminal timing must be
approximated.

**Decision.** Add a global `summary` policy (default every 6 hours over 6 hours) and a
30-second polling scheduler. It gathers a deterministic JSON snapshot first and asks a
dedicated internal `__summary__:<cellId>` session for the markdown narrative. That
session uses the existing read-only master tool scope and the cell's model/effort
defaults, and it is never exposed as a chat. Reports are stored in `cell_summaries`, so
the UI reads a row instead of re-running a model turn. Generations are serialized and
coalesced per cell; a failure backs off for `min(interval, 30 min)`. "Completed" and
"dropped" in a window are derived from `state` plus `updated_at`, and every report says
so.

**Cost.** A scorecard costs one model turn per cell per interval, and a failed harness
is retried with backoff rather than every scan. The report cannot replay a request that
moved through a state and back; a durable activity log is scoped separately. The global
policy cannot yet vary per cell, and unassigned work has no scorecard, both deliberate
follow-ups.

## D43. Unassigned work has no master

**Context.** The scheduler treated unassigned requests as a pseudo-cell, giving them a
global ticker, the global process template, a `__master__` chat, and a fallback
concurrency cap. That made "no cell" a second automation scope and let a global run
compete with the cell that actually owned a request.

**Decision.** Masters exist only for real cells. Remove `includeUnassigned`, the empty
scheduler key, `runUnassigned`, the global `runOnce` batch, the bare `__master__` session,
and the no-cell master drawer. `POST /api/master/run` requires a `cellId`. Unassigned
requests stay on the board and remain manually editable/chat-able; assigning one to a
cell opts it into that cell's master. Before each start/prod, the service re-reads the
request and skips it if it is missing, live, or no longer in the bucket's cell.

**Cost.** New requests are created unassigned, so they no longer get intake automation
until someone assigns a cell. Troubleshooting scripts that called the global run endpoint
must name a cell. Historical `master_events` with a null cell id stay readable and render
as "Unassigned".

## D44. The agent harness is a per-cell setting

**Context.** Both the Claude Code and OpenCode adapters existed, but `APS_HARNESS`
selected one process-wide. An operator who uses Claude at work and OpenCode at home could
not run both kinds of workspace against one brain, and every model/effort readout assumed
a single adapter.

**Decision.** `cells.harness` is nullable; NULL inherits `APS_HARNESS` (legacy
`SBOX_HARNESS` still works). Request, cell master, and summary sessions resolve their
adapter through their cell, while setup, KB, and unassigned sessions use the process
default. A cached `HarnessRegistry` owns one adapter per id. `session.json` stores
`{harness, sessionId, usage}`, and an id from another adapter is treated as absent, so a
harness switch starts fresh without losing the transcript or usage baseline. The engine
tracks the harness on each cached child; changing the cell kills the old child and spawns
the new adapter. Model catalogs are per harness, and `GET /api/models?harness=` /
`?cellId=` reports that adapter's list, `supportsEffort`, and default model.
`APS_DEFAULT_MODEL` applies to the process-default harness only; the non-default adapter
keeps its implicit default. `PATCH /api/cells/:id` clears `model` and `effort` on a
harness change, then reapplies any values supplied in the same request.

**Cost.** A brain can hold two live child-process shapes and two model caches, and the
operator has one more per-cell field to understand. In exchange, mixed Claude/OpenCode
workspaces share one board, scheduler, KB, and process policy, and no cross-adapter
session id or model id leaks through a harness switch.

## D45. Usage retention is a configurable raw-row prune

**Context.** The usage ledger grows once per completed agent turn. Without a bound it
outlives the dashboards that read it and bloats the brain database. The dashboards need a
predictable answer for "all time", and operators need a way to opt out of automatic
deletion.

**Decision.** `usage.retentionDays` lives in `config.json` and on the Config page,
default 90 days, `0` keeps history forever. A `UsageRetention` job runs after startup,
hourly, and when the setting changes. It deletes raw `usage_events` rows strictly older
than the cutoff in 1000-row batches with a `setImmediate` yield between batches, uses the
ledger's `created_at` index, joins an in-flight pass rather than starting a second one,
and reports one `usage.prune` error through the error sink on failure. It never runs
`VACUUM` or writes rollups.

**Cost.** "All time" totals cover the retained window; the UI and docs say so. Preserving
long-range totals requires daily rollups, which are deferred. A very large first prune
takes several short statements rather than one long transaction, but still completes in
one run. `VACUUM` is left to an operator who can stop the brain first. D52 later adds
daily rollups and a UTC-day-aligned cutoff; the rest of this decision still applies.

## D46. APS names are canonical, SBOX names stay as aliases

**Context.** The product renamed from Sandbox Harness to Agent Process Segments. Runtime
identifiers (environment variables, XDG directories, the SQLite filename, and the systemd
unit) still carried the old name, but a live install already had data, sessions, and
worktrees under those paths.

**Decision.** `APS_*` is canonical and `SBOX_*` remains a deprecated alias. `readEnv`
returns `APS_<name>` whenever it is defined (including an empty string) and only then
falls back to `SBOX_<name>`. Default paths use the new names, but choose an existing
`agent-process-segments` location first, then an existing legacy `sandbox-harness` one,
then the new location; explicit env paths always win. Startup never moves data. An
operator-invoked `npm run migrate:paths` moves the default data, config, and state
directories and the SQLite file (with WAL/SHM), never overwrites an existing destination,
and is idempotent. It refuses to run while a known brain unit is active, while a
visible process still has the planned paths open, while a brain answers its health
endpoint, or while an opt-in brain lock is fresh. On Linux it checks `/proc` for open
file descriptors and cwds, so foreground/dev and custom-unit brains are caught when
visible; it also probes
`http://127.0.0.1:<APS_PORT|SBOX_PORT|7391>/health` and accepts `--brain-url` for a
container, tunnel, or another host. With `APS_BRAIN_LOCK=1` the brain writes
`<dataDir>/brain.lock` every 10 s, and the migration treats a file younger than 60 s as
live even when no port is reachable (D100). `--allow-running` bypasses all four guards;
moving under a live brain can corrupt the database and sessions. A brain that did not
opt in, a shared database whose data directory is not shared, a non-HTTP or non-file
holder, or a process hidden by permissions is not detected. The unit template moves to
`deploy/agent-process-segments.service`.
Startup logs one warning naming every `SBOX_*` variable that is still set, with names
only and never values; renaming them to `APS_*` clears it.

**Cost.** Two names exist for one release, and a partial upgrade can keep using legacy
paths until the operator migrates. Moving a data directory also moves git worktrees,
whose metadata may need `git worktree repair`; the script warns instead of guessing. A
rollback to an older binary needs a unit or drop-in that passes the migrated paths under
the `SBOX_*` names. The startup warning stays for at least the next release after it
ships; removing `SBOX_*` support requires that warning plus updated upgrade and rollback
notes in this file, `README.md`, and `deploy/vps.md`.

## D47. Budgets are advisory, monthly, and read the usage ledger

**Context.** Operators need to see whether a cell or the whole brain is approaching its
spend budget. The usage dashboard already records one `usage_events` row per completed
turn, but budgets are a separate policy: a budget crossing must not change workflow.

**Decision.** Add a pure `domain/budget.ts` contract, an overall budget in `config.json`,
and a nullable `cells.monthly_budget_usd`. Budget periods are UTC calendar months.
`BudgetService` reads aggregate totals directly from `UsageRepository.totals`; the narrow
reader adapter added before the ledger existed was removed once the ledger landed. Missing
`cost_usd` is unpriced, never zero or estimated; an all-unpriced period is `unknown` and
does not alert, while mixed data alerts against a known lower bound.

Durable alerts live in `budget_alerts`, not `master_events`. Their identity includes the
budget amount and warning percentage, so changing either starts a new generation without
deleting acknowledged history. Exceeded supersedes warning; acknowledging one silences
that generation for the month. `BudgetService` evaluates on start, every 60 seconds, and
on settings/cell changes, reports failures as `usage.budgets`, and never affects a turn.
Advisory budgets never pause or block work; opt-in hard caps are D54, extended by D65 to
stop in-flight turns.

**Cost.** Budget status is shown on Config, the Usage page, and the app banner. The unique
alert identity includes REAL budget amounts, which is acceptable for operator-entered
dollar values. Advisory alerts never pause work; opt-in hard caps are D54/D65. External
delivery remains separate work; usage retention uses D45, daily rollups are added by
D52. A retention window shorter than the month makes spend a lower bound, which the docs
and UI say explicitly.

## D48. A request can override its cell's harness

**Context.** The cell harness covers the normal workspace, but one request
occasionally needs the other adapter: a provider-specific reproduction, a repo that
only builds under one CLI, or a migration test. Creating a second cell would lose the
request's queue, policy, and master. Keeping the harness process-wide would make the
per-cell setting useless.

**Decision.** Add nullable `requests.harness` and one resolution order: request, cell,
process default. A request turn resolves once and uses the same adapter for parser,
prepare, and spawn. The existing session/process pinning means a switch drops the cached
child and starts a fresh provider session without losing the normalized transcript.
KB/setup remain process-default; a master or summary remains cell-scoped.

A cross-harness request does not inherit the cell's model or effort, because those were
chosen for the other adapter. It uses its own model, then the resolved adapter's brain
default. A patch that changes the effective harness clears `request.model` unless the
same patch supplies a replacement; effort is retained because OpenCode ignores it and it
is useful if the request returns to Claude. `GET /api/models?requestId=` resolves through
the same helper, so the SPA cannot drift.

**Cost.** An override can point at an adapter whose CLI is not installed; that turn then
fails visibly rather than falling back. A harness change discards the provider session
id. Direct API callers that set `harness` and a model in one patch remain responsible for
choosing a compatible model.

## D49. Unreported cost is estimated from effective-dated prices

**Context.** Harnesses sometimes omit a cost even when they report tokens. Operators can
still want a spend estimate, but a guessed price or a silent zero would be worse than an
explicit unknown.

**Decision.** Add a `model_pricing` table with one row per exact model and
`effective_from` timestamp, five USD-per-million-token rates (input, output, cache read,
cache write, reasoning), a source citation, and a creation time. A turn's estimate uses
the latest row with `effective_from <= usage_events.created_at`; estimates are computed
at query time and never written over the reported `cost_usd`. Reported cost always wins.
The table starts empty, is edited on the Config page or through `/api/pricing`, and is
append-only for normal changes. A model with no effective price remains unpriced, and the
aggregates report reported, estimated, total, and unpriced counts separately.

**Cost.** Prices are operator-maintained, exact-match only, flat per model, and USD only;
there is no scraper, currency conversion, context-length tier, or effort multiplier. A
wrong effective date or model id leaves turns unpriced, which is visible as a lower bound
rather than silently understating spend. Historical estimates change when an operator adds
a backdated row, which is intentional because the row records the source and date.

## D50. Index all is a scoped, human-triggered bulk close

**Context.** Operators can accumulate several finalized requests with proposed digests.
Closing them one drawer at a time is slow, but a background auto-finalizer would remove
the human approval gate.

**Decision.** Add `POST /api/requests/index-all {cellId?}` and a small **Index all**
control in the Finalize column header. The scope is the current cell filter (omitted
means all cells) and only `state = finalize`. A request is skipped and left in Finalize
when it is still working or when it expects a KB digest but has none; `kbDigest = false`
requests close without a KB entry. The SPA requires a second click within four seconds.
The endpoint returns `{indexed, closed, skipped[], failed[]}`, and a per-request failure
does not abort the batch.

**Cost.** Bulk close is intentionally coarser than the drawer: it uses the saved digest
and does not wait for review of every card. A working request or one with a missing
digest needs the drawer. The action stays human-triggered; do not wire it into the master,
scheduler, or a background job.

## D51. The bundled MCP server key is `aps`

**Context.** The product renamed from Sandbox Harness to Agent Process Segments, but the
bundled stdio MCP server still registered as `harness` and was injected as
`mcpServers.harness` / `mcp.harness`. That key is not the agent-substrate seam: it is the
config key and tool namespace the harnesses receive, and it was leaking the old product
name into generated configs, tool cards, transcripts, and docs.

**Decision.** The bundled server key and handshake identity are `aps`. Claude receives
`mcpServers.aps` and the allow-list uses `mcp__aps__*`; OpenCode receives `mcp.aps` and
names its tool events `aps_<tool>`. `HarnessId`, `AgentHarness`, `APS_HARNESS`, the
`clarify/harness*.ts` files, and the `requests.harness`/`cells.harness` columns keep the
"harness" name, because they describe the agent adapter rather than this MCP server. The
`aps` key is reserved: a user MCP server with the same key is replaced by the bundled
server, matching the old `harness` precedence, and the brain logs one warning naming the
user's config file when that happens. Persisted transcripts are normalized at
the web boundary (`mcp__harness__*` to `mcp__aps__*`, `harness_*` to `aps_*`) rather than
rewritten in storage. The MCP `version` stays `0.1.0`, declared once as
`MCP_SERVER_VERSION` in `mcp/identity.ts`, because the app has no separate release
version.

**Cost.** A user cannot name their own MCP server `aps` without it being overridden; the
one-time warning names the config file so the operator can rename or remove the entry.
Old and new tool labels appear as one canonical name in
the UI, while the raw stored transcripts still contain the old prefix for audit purposes.
No database or session migration is needed because the generated config is recreated
every turn.

## D52. Daily rollups preserve usage history before raw pruning

**Context.** D45 bounded `usage_events` by deleting raw rows after the retention window,
so "all time" totals silently meant "the retained window". Operators need long-range
spend and token history without keeping every per-turn row forever. The ledger is written
only after a turn completes, so a background rollup cannot race an in-flight turn.

**Decision.** Before pruning, `UsageRetention` rolls eligible raw days into `usage_daily`,
one row per UTC day × scope × cell × request × model, then deletes the raw rows. Retention
uses the UTC-day-aligned cutoff `startOfUtcDay(now - retentionDays)` rather than D45's
exact millisecond, keeping at most one extra partial day and making rolled days complete
and non-overlapping. Rollups are written in chunks of at most 31 days per transaction,
starting at the earliest raw day rather than epoch 0, with an event-loop yield between
chunks. Each chunk replaces its `usage_daily` range, aggregates with the same
effective-dated price lookup as live queries, and advances the exclusive
`usage_rollup_state.rolled_through` watermark in the same transaction. Raw rows are
deleted only after the chunks through the cutoff commit.

Queries read from a normalized union: raw rows at or after the watermark and daily rows
before it, so the sources cannot overlap. Totals, day series, model/cell/request
breakdowns, and the budget totals all use that merged view.
`GET /api/usage` exposes `coverage.rolledThrough` so the Usage page can say which part of
history is daily, `coverage.retentionDays` so it can state the raw retention window,
and `coverage.lastPrune` (`{ranAt, deletedRows}`, null before the first pass) so it can
show when retention last ran and how many raw rows it pruned. All three ride on the same
response instead of a separate settings or status request. The pass evidence is persisted
in `usage_prune_state` so a restart does not blank it; each completed pass, including a
disabled window or a zero-row pass, replaces the singleton row. Hourly series stay
raw-only; day-aligned ranges (all-time, UTC budget months) are exact, while a rolled day
overlapping a custom range is included whole.
`retentionDays = 0` deletes nothing and builds no rollups.

**Cost.** Rolled-day estimates are frozen at rollup time, so later `model_pricing`
corrections apply only to raw days; retroactive repricing would be separate work. Raising
the retention window cannot restore raw detail already pruned, though daily totals remain.
A custom range that starts or ends inside a rolled day has day resolution at that edge.
The `usage_daily` table grows with distinct requests/models per day, not with turns, and
rollups add bounded synchronous transactions to the retention job. There is no `VACUUM`,
new dependency, or per-cell retention policy.

## D53. Master activity retention keeps follow-up markers

**Context.** `master_events` records one row per scheduler cycle, prod, review, advance,
skip, and created follow-up. Nothing pruned it, so a long-running brain accumulated cycle
and skip noise forever even after D45/D52 bounded `usage_events`. The activity UI reads
only the latest 50 rows, and scorecard history lives separately in `cell_summaries`.

**Decision.** Add `retention.masterEventsDays` to `config.json` and the Config page,
default 90 days, `0` keeps activity forever. A `DataRetention` job runs after startup,
hourly, and immediately when the setting changes. It deletes rows with
`created_at < now - masterEventsDays` in 1000-row batches with an event-loop yield between
batches and an in-flight promise guard, relying on `idx_master_events_created`. Deletion
is strict at the cutoff, uses `config.json` as the only source of truth, and never runs
`VACUUM`.

Rows with `action = 'followup'` are exempt. `MasterEventRepository.hasEvent()` is the
permanent deduplication key for `FOLLOW-UP:` titles (invariant 16); deleting an old marker
could recreate a follow-up if a stale request advanced again. These rows grow with created
follow-ups, not with scheduler cycles, so they stay small.

Activity is not rolled up. Unlike usage, there is no need for an aggregate table: the
reader wants recent rows, and scorecards persist their own reports. Failures go to the
error sink as `retention.prune` with table/cutoff/deleted counts only and retry on the next
tick; they never fail a turn.

**Cost.** A window shorter than 90 days can drop activity that an operator wanted for
audit; raising it later cannot restore pruned rows. Follow-up markers survive regardless,
so the table is not perfectly bounded, but their growth is tied to actual created work.
There is no per-cell policy, manual prune button, new index, schema migration, or rollup.

## D54. Hard spend caps are opt-in admission checks

**Context.** Advisory alerts tell operators when spend crosses a budget, but some cells
and installations need a stop-the-line cap. Silently converting an existing advisory
budget into a hard cap on upgrade would stop automation without warning. Enforcement also
has to account for estimated cost without changing the shipped alert semantics, and it can
only be checked at turn boundaries because the ledger is written after a turn completes.

**Decision.** Add `budget.pauseOnExceeded` and `cells.pause_on_exceeded`, both default
false. A scope with the flag pauses when cap spend, defined as reported plus estimated
cost for the current UTC month, is greater than or equal to its budget. Advisory
`spendUsd`, alert state, threshold math, and `budget_alerts` remain reported-cost-only.
`capSpendIsLowerBound` is true when any turn has neither a reported nor an estimated cost;
an all-unpriced or unmeasurable scope fails open rather than blocking work. An overall
pause refuses every new agent turn, including KB and setup; a cell pause refuses only that
cell's request, master, and summary turns. Master/summary schedulers skip paused cells
without failure backoff and note the transition once. Acknowledgement never overrides a
pause. Admission happens before `clarifyStarted`, state transitions, `agentStatus`,
session writes, or spawning; in-flight turns finished, with no reservations. D65 later
added in-flight cancellation on a crossing; reservations are still not used. Refusals use
`SpendCapError` and HTTP `409 spend_cap`. Pause state is recomputed from the ledger and
policy, so budget changes and month rollover resume without a restart.

**Cost.** Admission-only enforcement lets a concurrent or long in-flight turn overshoot the
cap; D65 stops in-flight work when a crossing is observed but keeps the no-reservation
limit. Estimated cost is only as good as the
operator-maintained price table, and an unpriced turn leaves cap spend a lower bound. The
pause flag adds an additive cell column and one optional budget field. This also fixes
`SettingsStore.load()`, which previously dropped the saved budget block on restart, because
the new overall flag must persist. External delivery remains separate; D67 adds the strict
unknown-cost option and D68 adds a bounded operator snooze for a paused scope.

## D55. Budget alerts are delivered by a durable, signed webhook outbox

**Context.** Advisory budget alerts were in-app only (D47). Operators need them to reach a
team channel or local automation without the brain offering credentials, OAuth, or a
second delivery stack. A webhook can be retried safely only if delivery is idempotent and
a configuration change cannot replay an old alert with new credentials.

**Decision.** Add `notifications.webhook` to `config.json` (`enabled`, `url`, `format`,
`secret`) and an opt-in outbound HTTPS webhook. `format` is `json`, `slack`, or `discord`;
JSON events are signed with HMAC-SHA256 over the raw body. `BudgetNotifier` enqueues one
`budget_alert_deliveries` row per `(alert_id, channel)`; the unique key is the idempotency
record across evaluations and restarts. Each row stores the `destination_hash` it was
enqueued under, so URL/format/secret changes mark old rows `skipped` while a newly enabled
webhook still sends the alert enqueued in that same evaluation. Attempts are bounded to
five on a 60 s/5 min/30 min/2 h schedule, honor `Retry-After`, do not follow redirects,
and time out after 10 seconds. Acknowledgement, prior months, budget/threshold changes,
and cell deletion skip pending rows through the existing alert reconciliation and FK
cascade. The secret is never returned by `GET/PATCH /api/config`; failures go to
`budget.notify` with ids and a short reason only.

**Cost.** A generic webhook plus Slack/Discord text bodies covers external delivery
without SMTP or bot credentials. Email (D57), native chat apps (D64), delivery
history/resend (D63/D81), and general event notifications (D66) were later built as
separate changes. The outbox adds one small table and
one `unref()`'d timer; delivery is advisory and never changes budgets, turns, or the HTTP
response path. `destination_hash` is a one-way hash stored only in the local database and
is never logged. D64 later replaces the `(alert_id, channel)` identity with
`(alert_id, destination_id)`; webhook rows keep `destination_id = "webhook"`.

## D56. Proof scripts share one scrub-then-pin env builder

**Context.** The e2e suite became hermetic first: inherited `APS_*`/`SBOX_*` settings and
API credentials are dropped before the mock pins are applied. The other proof scripts
still spread `process.env` and pinned only legacy `SBOX_*` names. Because `readEnv()`
prefers `APS_*`, a normally configured host overrode those pins, so `mcp-smoke` could call
the live brain (and exited 0 when every call failed), `claude-mock-smoke` could launch the
wrong adapter against the live port and database, and inherited `XDG_CONFIG_HOME` or
`OPENCODE_CONFIG_DIR` could still steer skills and adapter config resolution even after
prefix scrubbing.

**Decision.** `scripts/e2e/env.mjs` owns `scrubEnv(hostEnv)` and
`buildPinnedEnv(hostEnv, pins)`; the E2E name `buildE2eEnv` is an alias. Every proof
script — e2e, MCP smoke, Claude mock smoke, and screenshots — builds its child env through
the helper with a validated pin builder. Scripts that deliberately prove the legacy
aliases keep `SBOX_*` pins; scrubbing inherited `APS_*` names first is what makes those
pins authoritative. The Claude smoke pins its legacy `SBOX_CONFIG`/`SBOX_PROCESS`/
`SBOX_ERROR_LOG`; the MCP smoke pins the canonical `APS_*` equivalents and also
`XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`OPENCODE_CONFIG_DIR`, because `loadConfig()` and
`SkillCatalog` read those directories directly, outside `readEnv`. `mcp-smoke` now asserts
its tool round trips, persisted request, and KB entry, so a broken proof exits non-zero
instead of printing `MISSING ID`/`ERROR`.

**Cost.** The proof scripts import from an `e2e`-named module; renaming it to a neutral
path would churn imports, tests, and docs for no behavioral gain. The pins stay explicit
and per-script, so adding a script means adding a builder and a hostile-env test rather
than reusing one global env. `scripts/smoke.sh` is bash and keeps its own pinning; making
it share the contract is separate work.

The Claude smoke's own binary discovery is script-scoped too: `--claude-bin <path>` or
`CLAUDE_MOCK_SMOKE_BIN`, then `claude` on `PATH`. An inherited `APS_CLAUDE_BIN` (or the
legacy `SBOX_CLAUDE_BIN`) cannot choose the binary under test (the brain still reads
those normally), and the script-scoped variable is dropped from the child env by the same
`CLAUDE_*` scrub.

The chosen file must identify as Claude Code: the smoke runs `<bin> --version` with a 5 s
timeout and requires "Claude Code" in the output. A wrong `--claude-bin` or
`CLAUDE_MOCK_SMOKE_BIN` is an error, so an operator typo cannot quietly pass; a wrong
`claude` on `PATH` is skipped and the scan continues, so a hostile or unrelated PATH entry
cannot run the Claude proof. This only proves the binary's identity, not live model
behavior, which the mock cannot show.

## D57. Budget alerts also deliver by SMTP email

**Context.** D55 built one durable, signed webhook channel. Operators without a webhook
collector still need alerts outside the app, and a provider-specific chat API would add
credentials and API-version maintenance before the generic webhook formats were exhausted.
The outbox already keys rows by `(alert_id, channel)` and stores `channel`/`format` as
unconstrained text.

**Decision.** Add `notifications.email` (`enabled`, `host`, `port`, `secure`, `username`,
`password`, `from`, `to`) and an SMTP channel in the same `budget_alert_deliveries`
outbox. Email rows store `channel = "email"` and `format = "email"`; no migration is
needed. `nodemailer` is the transport, loaded lazily behind an injected `EmailSendLike` so
tests never open a socket and no real transport is constructed unless email is enabled and
a send is attempted. `secure: true` uses implicit TLS; `secure: false` requires STARTTLS
for every non-loopback host, matching the webhook loopback exception for local relays.
Certificates are always verified, credentials are optional but paired, and one transport
is created per send and closed on success, failure, or abort. The destination hash covers
host, port, TLS mode, from, sorted recipients, username, and password, so rotating any of
them skips queued mail instead of sending it with new credentials. Each channel is drained
and skipped independently; acknowledgement, prior months, and budget/threshold changes
still skip both. Subjects and bodies come from pure helpers in `domain/budget.ts`; the
message carries the alert sentence, UTC period, alert id, a stable `Message-ID`, and
`X-APS-Alert-Id`/`X-APS-Delivery-Id`. Auth/envelope/message/protocol failures are
permanent; connection, socket, DNS-temporary, timeout, and unknown failures retry on the
D55 schedule. The API returns `password: null` with `passwordSet` and reports per-channel
status, and `POST /api/notifications/email/test` exercises the sender without writing rows.

**Cost.** Email is plain text with a fixed layout and no HTML, attachments, DKIM, bounce
handling, provider APIs, or OAuth2; those are separate work. The password lives in
`config.json` (mode `0600`) because the brain has no keyring. A recipient list is capped at
ten. D64 later broadens the outbox key; email rows keep `destination_id = "email"`.
Delivery history/resend and non-budget events were later built as D63/D81 and D66. The
dependency is one runtime package with its own types and no transitive dependencies.

## D58. Request workdirs are owner-only

**Context.** `session.json` and `transcript.json` live under `$APS_DATA_DIR/requests/<id>/`.
The engine created the directory with the default `0755` and wrote both files with the
default `0644`, so under the usual `umask 022` any local account could read the full
conversation (user text, model output, tool inputs, command output, and file contents)
and the adapter session ids.

**Decision.** The `requests/` parent and every per-session workdir are created `0700`;
`session.json` and `transcript.json` are written through `writePrivateFile` (same-directory
temp file, rename, `chmod 0600`) so a write also repairs a loose file left by an older
version. Directory creation goes through `ensurePrivateDir`. A chmod or rename failure
propagates, matching `settings.ts` and `process/store.ts`. Mode tests skip on Windows; the
product targets Linux/systemd.

**Cost.** This is not encryption at rest, and root can still read the files. The SQLite
database is covered by D73; other data-dir artifacts are separate work. A bulk repair of
old, terminal workdirs that are not written again is `npm run repair:permissions` (D74).

## D59. Harness-reported error results fail the turn visibly

**Context.** Claude can finish a turn with `{"type":"result","is_error":true,...}` for
expired authentication, a rate limit, an invalid model, or a tool crash. The parser
recorded `isError`/`resultText` but emitted no event, and the engine only persisted a
failure when `turn.failure` was set. The turn therefore ended empty and silent. OpenCode
already emitted an `error` event, but the engine did not map it to `turn.failure`, so the
live error disappeared from the persisted `done` transcript and the error log.

**Decision.** A parser error event is a turn failure. The Claude parser detects
`is_error` and `error*` result subtypes, and returns one `{t:'error'}` whose message is
the trimmed, capped result text (fallback: `agent reported an error`). `Engine.consume`
maps the first error event to `turn.failure`, broadcasts it once, marks it reported, and
logs `engine.result` with session, harness, and request ids. `runTurn` does not
re-broadcast a reported failure, and `finishTurn` persists exactly one `⚠` line, deduped
by the exact labelled line. A later exit, duplicate error line, or OpenCode event cannot
duplicate the warning. There is no in-turn retry, no kill for a reported result, no
session write, and no usage change; the SPA already renders both the live error and the
persisted `⚠` text.

**Cost.** One new error-log source and a `failureReported` flag on `LiveTurn`. The
failure text is provider-facing and capped at the existing 8,000-char tool limit; it is
the only new error-log content and never includes a prompt or transcript. Classifying
provider errors and retrying them remain separate work.

## D60. Terminal request artifacts and worktrees expire on one window

**Context.** Every request gets `$APS_DATA_DIR/requests/<id>/` for `transcript.json`,
`session.json`, generated harness config, and a scratch `cwd`. Terminal transitions call
`engine.dispose`, which removes the linked checkout but never the request directory, and
the checkout removal swallows git failures. Finished requests therefore keep their
transcripts and any leftover checkouts forever.

**Decision.** Add `retention.requestArtifactsDays` to `config.json` and the Config page
(default 30, `0` keeps artifacts forever, max 3650). One startup/hourly job deletes the
whole request directory for `done`/`dropped` requests whose newest activity (row
`updated_at`, directory mtime, or `transcript.json`/`session.json` mtime) is strictly
before the cutoff, and removes `worktrees/<id>` for terminal, row-less, or
target-repo-less requests. It never touches a non-terminal request, a live turn, a
reserved session directory (`__kb__`, `__master__:*`, `__summary__:*`, `__setup__:*`),
or a non-UUID folder. Worktree removal uses `git worktree remove --force` from the
repository's common worktree and keeps the branch; a failed git removal falls back to
deleting the directory, and repo-level `git worktree prune` clears stale registrations.
Sweeps yield between batches, join overlapping runs, and report one `retention.artifacts`
record with counts and the cutoff only. There is no DB rollup, `VACUUM`, new route, env
var, or dependency.

**Cost.** Deleting the directory drops the terminal chat history and adapter session id;
a later chat starts fresh. Uncommitted work in an expired terminal checkout is
discarded, matching a normal terminal dispose. Reserved-session cleanup is separate, as
is visibility into the last sweep and worktrees orphaned by a `targetRepo` change.

## D61. Scorecard history retention keeps the newest report per cell

**Context.** The summary scheduler writes one `cell_summaries` row per generated report
(default every 6 hours per cell). The row holds the markdown scorecard plus its
`stats_json`; reads are only the newest report per cell and the latest five for the
drawer. Nothing pruned the table, so report history grew without bound.

**Decision.** Add `retention.cellSummariesDays` (default 90, `0` keeps history forever,
max 3650) alongside `masterEventsDays`: the same `config.json` block, the same
Config-page pattern of one card and one save per window, and the same startup/hourly
`DataRetention` pass. A report is deleted when `created_at` is strictly before
`now - cellSummariesDays`, except the newest row per cell as
`SummaryRepository.latest()` defines it (`created_at DESC, id DESC`). Deletes are
1000-row batches with an event-loop yield on the new `idx_cell_summaries_created` index,
and each table prunes in its own `try/catch`: one `retention.prune` record on failure,
the other table still runs, and the next tick retries. History is not rolled up, there is
no `VACUUM`, and per-cell windows remain out of scope.

**Why keep the newest row.** `latest()` drives both the drawer's last-known scorecard and
the scheduler's due-ness. Deleting it would blank the panel for dormant cells and cells
with scorecards disabled, and the scheduler would immediately regenerate a report for
every such cell. Keeping one row per cell is bounded by the cell count.

**Cost.** Up to one retained row per cell regardless of the window, and a correlated
keep-latest subquery inside each batch (backed by the two cell_summaries indexes). No
route, env var, column, or table changes.

## D62. Deleting a cell removes its activity and reserved sessions

**Context.** `DELETE /api/cells/:id` detached the cell's requests and deleted
`cell_summaries` and the `cells` row, but left every `master_events` row with that
`cell_id` and the lazily-created `requests/__master__:<cellId>/` and
`requests/__summary__:<cellId>/` directories. Artifact retention deliberately skips
reserved session ids, so those transcripts, adapter session ids, generated config, and
scratch `cwd` survived forever. An in-flight master cycle could also settle after the
delete and write new activity, notes, or a follow-up request for the dead cell.

**Decision.** `CellRepository.remove` deletes non-followup `master_events` in the same
transaction that detaches requests and deletes summaries. `followup` rows stay because
they are the permanent dedupe key for invariant 16 and the requests still exist as
detached rows. After the transaction, the DELETE route calls
`Engine.discardSession` for `__master__:<id>` and `__summary__:<id>`: it marks the id
discarded, cancels a live turn, waits for the background `runTurn` continuation to
settle, then recursively removes the session directory. Waiting is required because
`Engine.cancel` finishes the turn synchronously while `ensureProc`/`prepare` may still
write `session.json` or the scratch directory. A discarded id refuses new master/summary
turns and ignores notes, so a stale client cannot recreate it. `MasterService.record`,
`note`, and `createFollowUps` also no-op when the cell row is gone, so an in-flight cycle
cannot resurrect activity. Directory-removal failures are best-effort: each failed
session records one `cells.cleanup` error with the cell and session ids only, and the
delete still returns `204` because the database deletion is authoritative.

**Cost.** A deleted cell’s activity history is gone; follow-up markers remain forever with
no owning cell row, which is the same trade-off as activity retention. The discarded-id
set lives for the process lifetime (two ids per deleted cell); a crash between the
database delete and the `rm` can still leave a directory, which a startup sweep would
handle separately. Usage, budget-alert, and per-request artifacts are untouched; deleting
a cell still only detaches its requests.

## D63. Delivery history is a read-only audit and resend is guarded

**Context.** The alert outbox records every alert/destination attempt, but the
Config page only exposed aggregate pending/failed counts and the latest row. Operators
could not see why a specific alert failed or re-queue a notification that was skipped
after a destination change, short of editing SQLite.

**Decision.** Add `GET /api/notifications/deliveries`: a read-only, offset-paginated join
over `budget_alert_deliveries` and `budget_alerts`, filtered by channel, status, alert id,
and a `[from, to)` created-at window. It returns alert scope/cell, threshold, budget/spend,
attempts, next attempt, a sanitized error, timestamps, and a computed `canResend`. It
never returns `destination_hash`, a URL, credentials, recipients, or a payload body.
Add `POST /api/notifications/deliveries/:id/resend`, which re-queues only `failed` or
`skipped` rows whose alert is unacknowledged in the current UTC month and whose channel is
enabled and configured. Resend reuses the same row (the `(alert_id, destination_id)`
unique key stays the dedupe record), resets `attempts`, clears `delivered_at`, re-stamps
`format`/`destination_hash` to the current route, preserves `last_error`, and kicks a
flush. For chat, the current route must still resolve to the row's destination id.
`pending`/`delivering` is an idempotent no-op; delivered rows are immutable.

**Cost.** No schema change, migration, new dependency, or background job. The audit is an
ops list bounded by monthly alerts, two channels, and the configurable budget-alert
retention window (D77). D78 later replaces the join with an alert snapshot so history
survives alert deletion, and D81 extends the same read model and resend route to
operational event deliveries. Resends are not attributed to an operator because the app
has no user identity.

## D64. Budget alerts also deliver through native Slack and Discord bots

**Context.** The webhook channel can post Slack/Discord-shaped text to an incoming
webhook, but it cannot target a channel with a bot identity or route different cells to
different channels. The outbox deduped on `(alert_id, channel)`, so one alert could not
have more than one delivery row for the same provider. Operators with several cells need
the overall budget in one channel and selected cell budgets in others.

**Decision.** Add `notifications.slack` and `notifications.discord`, each with a bot token,
a list of `{ channelId, label }` destinations, an optional default destination, and
per-cell `{ cellId, channelId }` routes. The default receives the overall budget and is the
fallback for unrouted cells. Change the outbox identity to
`UNIQUE(alert_id, destination_id)`; webhook/email rows use their channel as the
destination id, while chat rows use `<provider>:<channelId>`. The old table is rebuilt on
migration and existing rows keep their behavior; D78 rebuilds it again to snapshot the
alert fields and drop the cascade. Each row stores a destination hash over
the provider, channel, and bot token, so a token or channel change skips pending rows
instead of sending them with new credentials.

Slack uses `chat.postMessage` with `Bearer` auth, `mrkdwn:false`, and unfurls disabled;
Discord uses the channel message endpoint with `Bot` auth and mention parsing disabled.
Bodies are text-only and include the alert sentence, threshold, UTC month, unpriced-turn
count, and a Usage link only for a non-loopback `APS_BRAIN_URL`. Slack's HTTP 200
`{ok:false}` is a failure; its rate-limit/internal codes retry and auth/permission/channel
codes fail. Discord `429` retries with `retry_after` from the body or header. Both use the
existing timeout, five-attempt schedule, no-redirect rule, and `budget.notify` error path.
Tokens are redacted from config responses and never logged; tests inject the sender.

**Cost.** One table rebuild plus one provider block per chat service, two test routes, and
two Config cards. Fan-out to multiple destinations for one scope, per-scope routing for
webhook/email, delivery history/resend, rich Block Kit/embeds, interactive
acknowledgement, and token storage outside `config.json` remain separate work.

## D65. Hard caps stop in-flight turns when a crossing is observed

**Context.** D54 refused new turns at a hard cap but let everything already running finish.
Operators read "paused" as "nothing is spending", yet a cell with several concurrent turns
could keep spending after the cap was crossed. Harness CLIs have no pause protocol, and the
ledger only records spend when a turn completes, so a long single turn cannot be seen or
stopped mid-flight from its own usage.

**Decision.** Add `SpendCapEnforcer.check()`, called after a usage row is written and after
`BudgetService.evaluate()` (the 60-second tick, settings changes, and the existing
cell/config evaluate calls). It snapshots `Engine.liveTurns()`, resolves admission once per
distinct cell, and stops every live turn whose scope is paused through
`Engine.cancelForSpendCap`. A stop kills the child with the existing SIGTERM→SIGKILL
escalation, marks the turn `cancelled` with `stoppedBy`, appends a deduplicated `⏸` agent
line, emits `{t:'paused', pause}` before `done`, keeps `session.json`, and sets request
`agentStatus` idle plus `unchecked`. Overall pauses stop every scope including KB, setup,
unassigned, master, and summary; a cell pause stops only that cell's live turns. There is
no SIGSTOP suspension, no persisted pause bit, and no automatic replay; the operator
resends after the pause clears and the saved session resumes.

A cap stop is a policy outcome, not an error: no `engine.turn`, `master.turn`,
`summary.generate`, HTTP error-log, or error-sink entry. A master candidate stopped this way
is not advanced and creates no follow-ups; a summary generation stopped this way throws
`SpendCapError` and the scheduler records no failure backoff. An admission race in the
master becomes a quiet skipped candidate instead of a logged failure.

Invariant 20 gains one narrow exception: a cap-stopped turn records usage the parser already
reported for completed steps (OpenCode `step_finish`) or a final result, because dropping it
would erase real spend from the ledger. User stop, dispose, and timeout still write nothing,
and no estimate is inserted into `usage_events`. Optional fields stay additive: the
`paused` event variant and `LiveTurn.stoppedBy` are the only contract additions. The
enforcer is single-flight with a bounded re-entry loop because a stopped turn recording
usage can trigger another check.

**Cost.** In-flight spend remains invisible, so the turn that crossed the cap has already
finished and a single long turn can overshoot; a just-started turn can be stopped
immediately by a sibling crossing. Enforcement adds two database reads per distinct live
cell at most once per completed turn and once per evaluation. Auto-resume of the interrupted
prompt, a broad partial-usage rule for user stop/timeout, and an operator override/snooze
remain separate work. D67 later adds strict unknown-cost enforcement.

## D66. Operational errors reuse the notification channels with a sibling outbox

**Context.** D55/D57 delivered budget alerts by a durable signed webhook and SMTP email,
and D64 added native Slack/Discord bot delivery. Failed request turns and master errors
still reached only the transcript, `master_events`, and the local error log, so an operator
had to watch the UI to notice a stuck factory. A second transport or a synthetic budget
alert would duplicate credentials, retry logic, and dedupe semantics or pollute the budget
banner.

**Decision.** Add per-event, per-channel opt-in routes under
`notifications.events.failedTurns`/`.masterErrors`. `turn.failed` covers request-scoped
turns that end in `engine.result`, `engine.exit`, `engine.timeout`, or `engine.turn`;
`master.error` covers `master.turn`/`master.cycle` failures and skips expected spend-cap
refusals. Events drain through the same `NotificationService`, channel settings,
destination hash, HMAC signing, 10-second timeout, retry schedule, and `Retry-After` as
budget alerts. Event rows use the configurable event-retention window from D89 rather
than the configurable budget-alert window. The sibling
`notification_event_deliveries` table keys `UNIQUE(dedupe_key, channel)`; a failed-turn key
is request+source+safe reason+UTC hour and a master key is cell+source+segment+UTC hour, so
a deterministic failure loop sends at most one message per signature per hour per channel.
It is a sibling rather than a synthetic alert because budget rows require an alert FK and
acknowledgement/period semantics. Event routes deliberately cover webhook and email only;
the native Slack/Discord bot channels remain budget-alert destinations in this change.
Payloads carry ids, title/state, harness/model, and a classification label only, never raw
error text, stderr, prompts, transcripts, or credentials. No route backfills historical
events; disabling a route marks pending rows `skipped`. Failures use error source
`notifications.event` with ids and a short reason.

**Cost.** A second small outbox table and a new Config card, no migration of existing
budget rows and no new dependency. Event history/resend initially remained outside the
budget history view; D81 folds it in. D80 later adds scorecard failures as a third event
kind, and D82 adds the configurable window and per-cell event routes. Bot event routes
remain a follow-up.

## D67. Strict unknown-cost caps fail closed on unpriced turns

**Context.** D54 hard caps count reported plus estimated cost and fail open when the
period contains a turn with neither, because the lower bound is still below the budget.
That is safe for availability but wrong for an operator who needs a true ceiling: one
unpriced model can hide any amount of spend for the rest of the UTC month.

**Decision.** Add `budget.pauseOnUnknownCost` and `cells.pause_on_unknown_cost`, both
default false, effective only when the same scope has `pauseOnExceeded` and a budget. A
strict scope pauses when `unpricedTurns > 0` for the current UTC month, even if cap spend
is below the budget. Estimated-cost turns do not trigger it because cap spend already
counts them. A reached cap still wins the pause reason (`cap_reached`), with
`unknown_cost` used only while the lower bound remains below the budget. `BudgetStatus`
carries `pauseOnUnknownCost` and `pauseReason`; `SpendPause` and the HTTP 409 carry
`reason`.

Pricing is effective-dated and recomputed on read, so adding a matching price clears the
pause on the next admission without a restart. Clearing the budget, disabling
`pauseOnExceeded` or `pauseOnUnknownCost`, or the next UTC month also clears it. Raising a
budget does **not** clear an unknown-cost pause because the trigger does not depend on the
budget amount. A turn with no reported model cannot match a price, so clearing the cap or
disabling strict mode is its only non-rollover remedy. Acknowledgement never clears a
pause. The master pause episode includes the reason so a cap-to-unknown transition notes
once.

Admission remains at turn boundaries; D65's in-flight stop applies when a strict pause is
observed, so a strict pause also stops live turns in that scope. Scope ordering is
unchanged, and a cell strict pause covers only that cell's request/master/summary turns. A
failed ledger read still fails open and is logged as `usage.budgets`, even in strict mode:
the policy governs cost data, not database availability. No new alert type is created; the
existing `pauses` array and banner surface the pause.

**Cost.** One additive cell column and one optional budget field. Strict mode can stop a
scope for the rest of the month over one unpriced turn, so operators must maintain prices.
The ledger-error fail-open is a deliberate availability tradeoff; a future fail-closed
ledger policy is separate work.

## D68. Hard-cap pauses can be snoozed for a bounded window

**Context.** D54, D65, and D67 made hard caps admission checks plus in-flight stops that
resume only when the budget, prices, or flags change, or the UTC month rolls over. That is
safe but rigid: an operator who needs a release review or a one-off maintenance run has to
raise or clear the budget, add prices, and remember to restore the policy. Acknowledgement
deliberately does not override a pause.

**Decision.** Add a durable `spend_cap_overrides` table. An override has a scope
(`overall|cell`), a UTC period, an expiry, an optional note, and a soft `revoked_at`. One
non-revoked row per scope and period is enforced by a partial unique index; re-granting
extends the same row. Grants require the scope to be a configured hard cap; the scope need
not be currently paused, so an operator can pre-authorize a window. An overall override
admits every new turn and suppresses the in-flight stop for every scope; a cell override
does the same for only that cell and can never release an overall pause. The window is
clamped before the next UTC period, so a snooze never outlives the budget month it was meant
for.

The override suppresses admission and the in-flight stop only. `status.paused`,
`pauseReason`, the `pauses` list, alerts, thresholds, delivery, and the budget itself are
unchanged; statuses gain `overrideId` and `overrideExpiresAt`, and `GET /api/budgets`
returns active `overrides` so the UI can keep the cap visible while new work is allowed.
`POST /api/budgets/overrides` creates or extends; `DELETE /api/budgets/overrides/:id`
revokes idempotently. A grant does not re-run evaluation: it only relaxes admission, cannot
require a stop, and `GET /api/budgets` reads active overrides live. A revoke does re-run
evaluation immediately, so the enforcer stops live turns in a scope that is still over its
cap; expiry is observed at the next evaluation (within 60 seconds) because there is no
per-override timer. Admission checks the overall override before the overall pause and
then the cell override, and `SpendCapEnforcer` therefore leaves covered live turns running
on its next check. A failed override read still fails open and is reported to
`usage.budgets` with `phase: admission`. Rows are bounded by
`retention.spendCapOverridesDays` (default 400 days) and pruned by the hourly retention
job in whole UTC budget months (see D97); the default matches the budget-alert retention
default. Policy edits and cell deletion do not rewrite or revoke
override rows; an inert
row simply expires.

**Cost.** One additive table and two routes, plus one shared SPA control. Turns already
stopped by a cap stay stopped, and a live turn keeps running while the override is active;
ending the override stops covered live turns at once, while an expiry is noticed by the
next evaluation. There are still no spend reservations or automatic replay. There is no
operator identity or approval workflow; the optional note is the only context recorded. A
read-only history view is D83; override grant/extension/expiry notifications are D84;
per-request overrides remain separate work.

## D69. Blank path overrides are ignored, with a startup warning

**Context.** `readEnv` treats an empty string as a defined value, which is right for
`APS_DEFAULT_MODEL=''` ("use the CLI default") and MCP's intentional empty request id.
Applied to a filesystem path it is not: `APS_DATA_DIR=''` made `resolvePath` return an
empty path, `pluginsDir` and request workdirs became relative, and `APS_DB=''`,
`APS_WEB_DIR=''`, and the other path variables were passed to SQLite, static serving,
and the harness spawn exactly as written. Whitespace-only values behaved the same way.

**Decision.** `loadConfig` reads its path settings through `readNonEmptyEnv` instead of
`readEnv`. A blank or whitespace-only value is ignored: the lookup continues with a
non-blank `SBOX_*` alias and then the existing default/legacy-location chain. The guard
covers `DATA_DIR`, `CONFIG`, `PROCESS`, `ERROR_LOG`, `DB`, `WEB_DIR`, `DOCS_DIR`,
`PLUGINS_DIR`, `TERMINAL_CWD`, `HARNESS_BIN`, `CLAUDE_BIN`, and `OPENCODE_BIN`. Startup
warns once through `console.warn`, names only, and never a value. `readEnv` and every
non-path setting keep their existing semantics, and `APS_DB=':memory:'` remains valid.
Non-blank paths are returned verbatim: no trimming, `~` expansion, or `path.resolve`, so
spaces and deliberate relative paths still work.

**Cost.** A blank override no longer fails fast; the brain runs on the default or the
legacy alias and the only signal is the one startup warning. A blank APS value therefore
can fall back to a still-set `SBOX_*` alias instead of blocking it. D46's rule that an
empty APS value wins still applies to every non-path setting; this is a deliberate
path-only exception.

## D70. Invalid settings blocks recover on their own

**Context.** `SettingsStore.load()` merged every block over its defaults and then
validated the whole object with one zod schema. A single bad value — a hand-edited
`budget.alertAtPercent`, a malformed SMTP port, an invalid bot token — failed the parse,
so the store returned all defaults. The next `PATCH /api/config` wrote those defaults
back, silently discarding unrelated blocks including a saved webhook URL and its signing
secret; the loss only appeared after a restart.

**Decision.** Validate ten units independently: `master`, `summary`, `usage`,
`retention`, `budget`, and the five `notifications` channels (`webhook`, `email`,
`slack`, `discord`, `events`). The field-level default merge still runs first, so
partial and legacy files keep their saved values and gain new defaults. A unit that
fails validation is replaced with that unit's `DEFAULT_SETTINGS` value, reported once as
`settings.invalid` with the unit name in `context.block`, and every other unit loads
unchanged. An unreadable, unparseable, or non-object file still falls back to all
defaults (`settings.unreadable`, or `settings.invalid` with `reason: 'not-an-object'`),
and a final whole-object parse keeps a future block from slipping through unnoticed.
A parse failure is reported as `invalid JSON` plus the parser's position when available
(`reason: 'invalid-json'`); the raw V8 message is never logged, because it can quote the
input and `config.json` can hold credentials. Loading never writes; the next successful
patch persists the recovered default. D76 preserves the file's original bytes before
that patch rewrites it.
Notification channels are separate units because they hold separate credentials: a bad
email port must not reset a webhook secret.

**Cost.** A bad field resets its whole unit, so an invalid `alertAtPercent` also drops a
saved `monthlyUsd` from the loaded settings. There is no last-valid-value cache — the
store loads once per process — and per-field salvage is unsound because the block
`superRefine` rules are cross-field. Reports carry the block name, file path, and zod
issue paths only, never the URL, secret, password, token, or channel id. The recovery
table adds a modest amount of schema wiring and a coverage test that fails when a future
block or channel is added without a recovery unit.

## D71. Blank XDG base directories are ignored too

**Context.** D69 made blank APS/SBOX path overrides fall back to an alias or default, but
`loadConfig` still read `XDG_CONFIG_HOME` and `XDG_STATE_HOME` with `??`. An empty or
whitespace-only value therefore produced relative `config.json`, `process.json`, and
`errors.log` paths, and built a relative legacy candidate that could hide an existing
`sandbox-harness` location.

**Decision.** Add `readNonBlankEnv(env, key)` for one exact env name and read both XDG
base directories through it. A blank or whitespace-only base is ignored: resolution
falls back to `<home>/.config` / `<home>/.local/state` and then the existing
canonical/legacy choice, so a real legacy location can still be selected and reported in
`legacyPaths`. The startup blank-path scan reports the two exact XDG names alongside the
APS/SBOX path names, sorted and names-only. Non-blank values stay verbatim, with no
trimming, `~` expansion, or `path.resolve`; `readEnv`, `readNonEmptyEnv`, and every
non-path setting keep their semantics.

**Cost.** A blank XDG base now runs on the default or legacy location instead of failing
fast, and the only signal is the startup warning. `HOME` has no such guard; a blank
`HOME` still makes the fallback bases relative and is separate work.

## D72. Terminal transitions retire legacy branches automatically

**Context.** D7 kept every branch on worktree removal and left legacy `sbox/<id>` refs
for an operator running `npm run migrate:branches`. That made the rebrand's cleanup a
manual chore, and terminal requests could keep a legacy ref indefinitely.

**Decision.** `Engine.dispose` runs the per-row retirement after `removeWorktree`, so
every terminal path (`done` through index/finalize or transition, and `dropped` through
transition/drop) uses one hook. The helper reuses the CLI's conservative decisions:
rename a lone legacy ref, delete it only when contained in `aps/<id>`, repair a row
whose legacy ref is gone, and skip non-terminal, checked-out, missing, and diverged
rows. DB updates reuse the guarded `migrateLegacyBranch` and preserve `updated_at`. A
separate `LegacyBranchSweeper` runs at startup and hourly to cover rows that were
already terminal and to retry transient git failures; it is not folded into
`ArtifactRetention` because that service is disabled when `requestArtifactsDays` is 0.
Automation applies directly because its dispositions cannot lose commits. Diverged
pairs are logged, never resolved automatically, and there is no disable setting.

**Cost.** A terminal transition now performs a few git probes when the row still stores
a legacy branch; canonical rows do no git work. A persistent divergence logs once per
hourly sweep until a human resolves it. Orphan `sbox/*` refs have a separate opt-in
`--prune-orphans` path, and canonical-branch pruning remains separate work.

## D73. SQLite database and sidecars are owner-only

**Context.** `openDb` created the database parent with the default mode and let SQLite
create the database, `-wal`, and `-shm` files at SQLite's default `0644` under the usual
`umask 022`. The database holds every request, KB entry (derived from transcripts),
digest, budget alert, usage row, and scorecard, so any local account could read the whole
brain state. SQLite copies the database file's mode to newly created WAL/SHM sidecars,
but a sidecar that already exists is opened as-is, so repairing only the main file is not
enough.

**Decision.** `openDb` tightens the database with `ensurePrivateFile` before opening it,
so SQLite creates new `-wal`/`-shm` sidecars at `0600`. After `journal_mode=WAL` is set,
a second sweep forces the database, `-wal`, `-shm`, and any leftover `-journal` to
`0600`; that repairs an older install on every startup. A missing database parent is
created `0700`, but an existing parent is never chmodded because the default parent is
the repo/cwd. `:memory:` skips every filesystem call. A chmod failure propagates (fail
closed), matching `writePrivateFile`, `settings.ts`, and `process/store.ts`; the POSIX
mode tests skip on Windows.

**Cost.** This is not encryption at rest, and root can still read the files. The deploy
`upgrade-vps.sh` snapshot is covered by D86. The maintenance `legacy-branches-cli.ts` now
opens through `openExistingDb` (D87), so a direct CLI run also repairs loose files.

## D74. Existing request workdirs are repaired explicitly, not recursively

**Context.** D58 repairs a session when the engine writes it again, but terminal
requests and reserved sessions are never rewritten, and artifact retention never prunes
reserved sessions. A live install can therefore keep `0755` session dirs and `0644`
transcripts indefinitely, even after the owner-only change ships.

**Decision.** Add `npm run repair:permissions`, a built maintenance CLI
(`src/server/src/maintenance/repair-permissions.ts` plus `repair-permissions-cli.ts`). It
is a dry run by default and changes modes only with `--apply`. It scans
`$APS_DATA_DIR/requests`, each direct child session dir, and the known artifacts
(`cwd/`, `opencode/`, `session.json`, `transcript.json`, `mcp-config.json`, and
`opencode/opencode.json`), setting dirs `0700` and files `0600`. It uses `lstat` for the
top-level `requests/` path and for children, records a symlinked `requests/` root as one
error (`is a symbolic link`) without chmodding or descending through the link, skips
symlinked children and non-regular entries, treats `ENOENT` as a skip, continues after
other failures, and exits 1 when any entry fails. It never recurses into `cwd/`, never
touches the data-dir root, plugins, worktrees, SQLite, the error log, or unrelated
siblings, and never opens the database. The top-level `requests/` rule changed in D135;
this entry originally followed a symlinked root with `stat`.

**Cost.** The repair is an explicit post-upgrade step, not automatic. It is not
encryption at rest and root can still read the files. A boot-time recursive repair is
rejected because `cwd/` contains unrelated git checkouts and repository files. The
automatic post-upgrade hook and the error-log/data-root modes are separate work.

## D75. Unreadable conversation state is reported and preserved

**Context.** `readStoredSession` and `loadTranscript` treated every failure as empty
state: a missing file, an `EACCES`/`EISDIR` read error, torn JSON, or a valid JSON value
of the wrong root shape all became `null` / `[]`. The next `writeSession`,
`writeStoredUsage`, or `saveTranscript` then replaced the file, destroying the only copy
of the transcript or the adapter session id. D58/D73/D74 fixed modes and repairs but
deliberately left the read paths alone.

**Decision.** Add a three-state engine reader: only `ENOENT` is "missing"; any other
read error, invalid JSON, a non-array `transcript.json`, or a non-object
`session.json` is "unreadable". Reads still return the empty fallback and never mutate a
file, but report the first unreadable observation per path per process (error sink plus
`console.warn`, shared `warnOnce` key) with `session`, `file`, and a safe reason
(`unreadable: <code>`, `invalid JSON`, `not a JSON object`, `not a JSON array`). Before a
write to an unreadable file, rename it to `<name>.unreadable-<timestamp>-<random>` in the
same directory, chmod `0600`, then write through `writePrivateFile`. If the rename fails,
log `preserved: false` and skip the write rather than throw; `finishTurn` calls
`saveTranscript` from a `finally`, so a throw there would strand the turn. Never copy
`JSON.parse` text or file contents into a log. The bulk `repair:permissions` scan stays
exact-name and does not include quarantine files.

**Cost.** The old transcript is preserved but not merged: the live transcript restarts
from messages produced after the corruption. A corrupt `session.json` cannot be resumed,
so the next turn starts a fresh harness session. Quarantined files accumulate until
artifact retention deletes the whole workdir, and the request UI still shows the empty
fallback (follow-up `48054349`). There is no size cap or CLI for quarantine files, no
JSON salvage, and no encryption at rest; root can still read them.

## D76. An unusable settings file is preserved before the first overwrite

**Context.** D70 recovers an invalid `config.json` unit by unit in memory and leaves the
file untouched while loading. The next `PATCH /api/config` then writes the recovered
defaults back, so the saved values that failed validation — and, for malformed or
non-object files, the whole original file — are silently destroyed. That is D70's
documented cost, but the operator has no copy to inspect or restore.

**Decision.** A load that could not use the file as-is marks the store: a read error
other than a missing file, invalid JSON, a non-object top level, any unit replaced by
`recover()`, or the final whole-object fallback. Before the first save after such a
load, `SettingsStore` re-reads the file and copies the exact bytes to a sibling
`config.json.invalid-<UTC stamp>` (with `:` and `.` replaced by `-`, and a numeric
suffix if that name exists). The copy is written with `writePrivateFile` (`0600`,
because it can hold a webhook secret, SMTP password, or bot tokens) and never overwrites
an earlier copy. Loading still never writes; a clean or missing file never creates a
copy, and the flag clears after one copy so later saves in the same process do not
duplicate it. Success warns once with both paths only. If the copy cannot be written,
the save is refused and reported as `settings.backupFailed`, so the file is never
replaced without one.

**Cost.** Copies accumulate until an operator deletes them; bounding them is separate
work. The snapshot is not encrypted and is never read back or repaired automatically. A
file edited on disk after the process loaded it is outside this rule; the store saves
its in-memory view either way. D88 surfaces the copy's path on the Config page.

## D77. Budget alert history has a configurable, period-safe retention window

**Context.** `budget_alerts` kept every acknowledged alert forever, and
`budget_alert_deliveries` was pruned only once at notifier start with a hardcoded 400-day
age. That made the outbox grow with every alert/destination attempt, ignored settings
changes until a restart, and could not be disabled or tuned by an operator.

**Decision.** Add `retention.budgetAlertsDays` (default 400, `0` = keep forever, max
3650) and prune both tables from the existing startup/hourly `DataRetention` pass. Delete
only terminal `budget_alert_deliveries` rows (`delivered`, `failed`, `skipped`) and only
acknowledged `budget_alerts` rows, in 1000-row batches with an event-loop yield. Cap the
effective cutoff at the start of the current UTC period: a delivery row is the
`(alert_id, destination_id)` idempotency record, a current-month acknowledged alert
suppresses a lower-severity alert through `hasAcknowledged()`, and current-month
failed/skipped rows must stay resendable. `pending`/`delivering` rows are never pruned,
and unacknowledged alerts stay under budget reconciliation. Deleting an expired
acknowledged alert leaves its snapshotted delivery history in place; terminal delivery
rows are pruned by the delivery pass and orphaned pending rows are skipped by the notifier
drain (D78). Add `idx_budget_alert_deliveries_created` for the cutoff scan; `budget_alerts`
already has a `created_at` index. Each table reports its own result and one
`retention.prune` failure, and the old notifier-start delivery prune is removed. The
operational event outbox is handled separately by D89.

**Cost.** The current UTC month is never pruned, so a window shorter than a month behaves
as "keep the current month"; the default 400 days preserves the previous delivery
behaviour. Expired acknowledged alerts keep their snapshotted delivery history until the
delivery rows themselves expire. There is no rollup, per-channel window, manual prune, or
`VACUUM`, and `notification_event_deliveries` retention is handled by D89.

## D78. Delivery history snapshots its alert instead of cascading with it

**Context.** D63 built the read-only delivery history as a join over
`budget_alert_deliveries` and `budget_alerts`, and left the delivery row's
`ON DELETE CASCADE` in place. Budget evaluation deletes unacknowledged alerts whenever a
budget is cleared or changed, the warning identity changes, a cell disappears, or the UTC
month rolls over. Those deletes removed the corresponding history, so an operator could
not audit why an alert failed after the alert itself was gone. D77 added retention that
also deletes acknowledged alerts, which had the same effect through the cascade.

**Decision.** Store the alert fields on each delivery row at enqueue time: `scope`,
`scope_id`, `threshold`, `alert_at_percent`, `budget_usd`, `spend_usd`,
`unknown_cost_turns`, `alert_period_start`, `alert_created_at`, and
`alert_acknowledged_at`. Drop the `budget_alerts` foreign key and its cascade; keep
`UNIQUE(alert_id, destination_id)` as the idempotency record. History reads the snapshot
only, keeps resolving the cell name live with a `Deleted cell` fallback, and never returns
a destination or payload. Snapshot values are immutable except that acknowledging an alert
stamps `alert_acknowledged_at` on its delivery rows in the same transaction. The send path
still refuses to deliver an alert that no longer exists and marks orphaned pending rows
`skipped` during the drain. Resending an orphan returns `409 alert_deleted`; a missing
delivery id still returns `404`. The table is rebuilt on migration from either earlier
shape, backfilling snapshots from `budget_alerts` and keeping `destination_id = channel`
when the oldest table had no destination id.

**Cost.** One table rebuild and ten columns. Snapshot budget/spend values are point-in-time
and can differ from the latest alert or budget; that is the intended audit semantics.
Alert rows and delivery rows are no longer transactionally coupled after enqueue, so the
orphan sweep is the guard against sending a deleted alert. Migrated rows whose alert was
already gone get safe default snapshot values; current installs cannot have that state
because the old cascade removed them first. Resends remain unattributed. D81 later adds
event rows to the same history and resend view without changing this budget snapshot.

## D79. Finalize is a manual-only segment

**Context.** When a cell enabled the Finalize segment, the master prodded every idle
request in `finalize` each `idleMinutes`. Cycles evaluate right-to-left and fill the
cell's spare `maxConcurrent` from the latest segment first, so those digest-proposal turns
took the whole bucket and starved `plan`, `implement`, `review`, and `merge` until the
operator indexed. The digest is also the one step that closes a request into the KB, so
turning it into an automatic loop contradicts the human gate.

**Decision.** `isSchedulableSegment` in `process/definition.ts` excludes `finalize`; the
master filters evaluation and candidate selection through it, so no stored policy can
make Finalize a candidate. Existing `process.json` files with `finalize.enabled: true`
still load and are accepted by `PATCH /api/process`; the flag is ignored rather than
migrated or rejected. The process editor shows Finalize as a “Manual” segment with its
schedule controls disabled. Review and Merge still advance a request into `finalize` on
`READY TO FINALIZE`, and the manual route (`POST /api/requests/:id/finalize`,
`finishRequest`, `index-all`) is unchanged.

**Cost.** A request that reaches Finalize no longer gets an automatic digest proposal, so
**Index all** skips it as `no_digest` until the human presses Finalize or writes the
digest. The finalize segment entry and its schema fields remain for config compatibility,
but its prompt, idle threshold, caps, and enable flag no longer affect any turn. The
master no longer converts a finalize backlog into queued work; that is intentional.

## D80. Scorecard failures reuse the operational event outbox

**Context.** D66 added `turn.failed` and `master.error` to the signed webhook/SMTP-event
outbox, but scorecard generation failures still reached only the scheduler's per-cell
`lastError`, the scorecard card, and the local `summary.generate` log. An unattended cell
could stop producing scorecards without an operator watching the UI, even though the same
webhook/email channels were already configured for other operational failures.

**Decision.** Add `summary.failed` as a third kind under
`notifications.events.summaryFailures`, with independent webhook/email flags defaulting
false. `SummaryService` emits once per failed generation through the existing
`NotificationService.observeSummaryFailure` path: an engine result/exit/timeout/turn maps
to `summary.result|exit|timeout|turn` with the engine's safe reason; empty model output is
`summary.empty`; a write failure is `summary.store`; an unexpected start/turn error is
`summary.turn`. A cap stop, the already-running guard, and a cell deleted mid-run are not
failures and do not notify. The v1 `summary` envelope carries only cell id, classification,
safe reason, and timestamp; raw failure text stays in the transcript and `summary.generate`.
The dedupe key is cell+source+safe reason+UTC hour, so a failing scheduler retries produce
at most one message per channel per hour. Delivery reuses D66's destination hashes, signing,
timeout, retry, `Retry-After`, crash recovery, and the configurable event-retention window
from D89; event routes remain
webhook/email only. SQLite cannot alter the existing `kind` CHECK, so `migrate()` performs
a one-time table rebuild that preserves every delivery row and the unique key.

**Cost.** One small setting, one Config row, one SummaryService callback, and one guarded
table rebuild. Event delivery history/resend were later added by D81, and D82 adds
per-cell routing and configurable coalescing windows; bot event routes remain out of scope.
A scorecard failure emits after the generation has already rejected, so the hook is
advisory and cannot change scheduler backoff or an HTTP response.

## D81. Delivery history and resend cover operational events

**Context.** D63/D78 built a read-only audit and guarded manual resend for budget-alert
deliveries only. D66 added a sibling `notification_event_deliveries` outbox for
`turn.failed`, `master.error`, and `summary.failed`, but the Config page exposed only
aggregate event pending/failed counts. An operator could not see which event failed,
why, or re-queue a failed/skipped event row without editing SQLite.

**Decision.** `GET /api/notifications/deliveries` reads both outboxes and returns one
newest-first list with a `source` discriminator. Budget rows keep `alertId` and their
immutable alert snapshot; event rows carry a safe `event` projection built with the same
pure envelope builders used outbound: kind, title, human text, failure source/reason,
turn/request/cell ids, segment, and occurrence time (scorecard rows carry source/reason
and no request/segment). Event history never returns
`destination_hash`, a URL, credentials, recipients, raw payload JSON, stderr, prompts,
transcripts, diffs, or model output. An unreadable payload renders a fallback label
instead of hiding or throwing. The merge is `(created_at DESC, id DESC)`; `total` is the
sum of matching per-source counts, and `limit`/`offset` apply to the merged list. Filters
add `source` (`budget|event`) and `kind`
(`turn.failed|master.error|summary.failed`); the two are mutually exclusive, `alertId`
is budget-only, and incompatible combinations are `400`.
Channel, status, and the `[from, to)` window apply to both sources.

`POST /api/notifications/deliveries/:id/resend` looks up the budget row first and then the
event row. Event resend re-queues only `failed`/`skipped` rows and requires both the
kind/channel event flag and the channel to be enabled/configured. A disabled route is
`409 event_disabled`, rather than overloading `channel_disabled`, so an operator's
per-event opt-out is never bypassed. The row is reused (`attempts` reset,
`next_attempt_at` now, `delivered_at` cleared, `format`/`destination_hash` re-stamped,
`last_error` preserved) and drained by the normal notifier. `pending`/`delivering` remains
an idempotent no-op, `delivered` remains immutable, and unknown ids remain `404`.
`idx_notification_event_deliveries_created` supports the audit sort and retention scan.

**Cost.** No table rebuild, new route, or dependency. Merged pagination fetches
`offset + limit` from each included source and merges in the service; the existing
100-row page cap bounds it. Event history remains webhook/email only because event routes
do, and event rows use the configurable retention window from D89. The event projection is
read-time: a renamed or deleted cell shows its current name or `Deleted cell`, and
malformed legacy payloads show a safe fallback rather than their raw body.

## D82. Event notifications expose a coalescing window and per-cell routes

**Context.** D66 and D80 put `turn.failed`, `master.error`, and `summary.failed` into
`notification_event_deliveries` with one row per failure signature per UTC hour, and every
enabled webhook/email route received every cell's events. Operators with several teams need
a shorter or longer noise window and a way to send one event kind/channel only for selected
cells. The outbox already has a stable per-signature identity, a destination hash, and a
drain that skips pending rows, so this is a policy extension rather than a second transport.

**Decision.** Add `notifications.events.coalesceMinutes` (integer 1–1440, default 60) and
`notifications.events.routes` (`{ kind, channel, cellId }`, default empty, at most 200).
The coalescing window is a fixed tumbling bucket anchored at the Unix epoch, so the default
60 exactly preserves the old UTC hour; the dedupe key includes the signature, window
length, and window start. Routes are an optional allowlist per `(kind, channel)`: no route
for that pair means every cell (including unassigned turn failures), and one or more routes
mean only exact cell-id matches. The kind/channel boolean and global channel enablement
still gate delivery. A nullable `cell_id` on each event row lets the drain mark pending
rows outside the current allowlist `skipped`; delivered/failed history and destination-hash
rotation keep their existing behavior. Arrays replace wholesale in a patch, and the event
settings remain one recovery unit.

**Cost.** The event settings and Readme/API shape grow by two fields and the table by one
nullable column; no row rebuild or new dependency. Narrowing a route is terminal for
already-pending rows, and enabling a route later never revives them. Changing the window
starts a new key space, so one duplicate message is possible in the transition window;
existing rows are never re-keyed. Per-cell destination URLs, per-kind windows, native
Slack/Discord event routes, and an explicit per-destination rate cap remain separate work.

## D83. Spend-cap override history is a read-only view over retained rows

**Context.** D68 stores each hard-cap snooze in `spend_cap_overrides` and keeps revoked and
expired rows until their retention window passes, but the operator UI only exposed the
currently active overrides. There was no way to see when an override was granted, whether
it had been extended, or whether it was revoked or simply expired.

**Decision.** Expose the retained rows as a read-only history instead of adding a second
event ledger. Add `extended_at` and `extension_count` to the existing table: a re-grant
increments them only when the stored `expires_at` moves later, so a note-only or shorter
re-grant refreshes `updated_at` without claiming an extension. Existing rows read `NULL`/`0`;
pre-migration extensions are not backfilled. `GET /api/budgets/overrides/history` lists
active, revoked, and expired rows across UTC periods, newest period then newest grant, with
optional `scope`, `cellId`, `state`, `from`/`to` period bounds, `limit`, and `offset`. State
is derived at read time (`revoked` wins over `expired`, then `active`). `active` is a
lifecycle state, not a policy-effectiveness check: a budget/cell edit can leave a row inert
and the live status/banner remains the source for current pause coverage.

The route is read-only: it never writes, evaluates budgets, admits or stops a turn, changes
alerts, or logs expected reads. The Config page renders a **Spend cap override history**
card after **Spend budgets**, with scope/state filters, 10-row pagination, refresh, and
columns for scope, state, period, granted, extended, expires, revoked, and note. It
refetches after a snooze or end-override. Deleted cells resolve to `Deleted cell` live. The
existing override prune bounds history; there is no new retention setting, export, identity,
or "who" attribution. A re-grant after expiry reopens the same row, so intermediate expiry
gaps and each extension's prior expiry are not retained. A per-event audit ledger remains
separate work.

**Cost.** Two additive columns, one read-only route, and one SPA card. No new table, event
write path, dependency, or change to budget, alert, admission, enforcement, or delivery
semantics.

## D84. Spend-cap override transitions reuse the operational event outbox

**Context.** D68 made hard-cap snoozes durable and D83 exposed their history, but an
operator who was not watching the UI had no out-of-band signal when a snooze started or
ended. The existing `notification_event_deliveries` outbox already provides signed
webhook/email delivery, retry, history, status, and resend; a second transport or a
synthetic budget alert would duplicate that machinery and disturb the alert model.

**Decision.** Add `spend.override` as a fourth event kind under
`notifications.events.spendOverrides` (default webhook/email off) with payload `change:
granted | extended | expired`. A successful grant emits synchronously when the stored
expiry moves later (or the row is new) and the target status is still `paused`; a no-op
re-grant, a pre-authorized grant while under budget, and a rejected grant are silent. An
expiry is observed by the existing 60-second budget evaluation. A new nullable
`spend_cap_overrides.expiry_handled_at` marker records that the transition was evaluated;
the evaluator emits only when the scope is still `paused` and `status.overrideId` is null,
then marks the row handled even when it stays silent, so a later spend increase cannot send
a stale expiry. A later-expiry grant clears the marker. Revocation is not notified, and an
expiry covered by another active override (for example an active overall override on a
cell row) is silent; the covering row's own expiry notifies when coverage ends. Dedupe is
`override:<id>:<change>:<expiresAt>` rather than the failure coalescing window, so an
extension is a new event and an identical repeat is suppressed. Cell event routes restrict
cell-scoped override events, but an overall override has no cell and is never filtered by a
route. The payload carries ids, scope, pause reason, budget/cap spend, lower-bound flags,
expiry, and the optional note; it never carries prompts, transcripts, destinations, or
secrets. The table kind CHECK is extended by a guarded rebuild that preserves `cell_id`.

**Cost.** One additive column, one event kind/route, one BudgetService callback plus the
expiry sweep, and Config copy. No new HTTP route, dependency, alert, admission, pause,
banner, or in-flight behavior change; override notifications are advisory and may lag an
expiry by up to one budget evaluation.

## D85. Recovered settings warnings reach the Config page

**Context.** D70 recovers an invalid settings unit to its defaults and reports
`settings.invalid` only to the error log and the server console; D76 preserves the
unusable file on the next save. An operator who opened the Config page after a bad
hand-edit saw defaults with no explanation and no way to tell which block had been reset.

**Decision.** `SettingsStore` retains the units recovered by the load that produced the
cached settings and exposes them through `warnings()`. Each entry is `{ block, message }`:
`block` is the same unit name reported as `settings.invalid` (`master`, `budget`,
`notifications.email`, and so on), or `null` when the whole file was unusable; `message`
is the zod issue text for a unit and a fixed reason for a file-level failure. A missing
file is silent; a read error keeps only the short error code. Reports never carry a saved
URL, secret, SMTP password, bot token, channel id, or raw file content. `GET` and `PATCH
/api/config` return `warnings`, so the Config page can name every reset block in one
non-dismissible banner. The list is per-load in-memory state, not persisted and not a
`config.json` key. A successful patch rewrites the file with the recovered defaults and
preserves the original (D76), so it clears the list; a rejected patch leaves both the file
and the warnings untouched. The banner adds no repair action: saving any card is the
existing resolution path, and every Config-page save applies the path and warnings from
the response through one helper. The contract lives in a Node-free module so the SPA can
re-export the type without pulling `node:fs` into its bundle.

**Cost.** One pure contract module, a store accumulator, two additive response fields, and
one Config card. No change to validation, recovery, backup, redaction, or which blocks
exist.

## D86. Upgrade run directories and database snapshots are owner-only

**Context.** `deploy/upgrade-vps.sh` wrote its `VACUUM INTO` snapshot to
`~/.aps-cutover/upgrades/<UTC>/db-backup.sqlite` inside a directory created with a bare
`mkdir -p`. Under the usual `umask 022` the run directory was `0755` and the snapshot
`0644`, so any local account could read the full brain state (every request, KB entry,
digest, budget alert, usage row, and scorecard) from the pre-upgrade snapshot. The run
directory also holds `upgrade.log`, `state`, the before/after JSON evidence, and the
dist/node_modules rollback trees. The snapshot is especially sensitive because an operator
may copy it out before a manual restore.

**Decision.** Every run directory is created owner-only: `prepare_run_dir` runs
`mkdir -p` under a local `umask 077` and then forces the directory to `0700`. The same
helper runs on the internal `--run --run-dir` path, so a retried run tightens a directory
left at `0755`. A missing `~/.aps-cutover`/`upgrades` ancestor chain is created `0700`; an
existing ancestor is never chmodded, matching D73's parent-directory rule. The `node`
subprocess that runs `VACUUM INTO` also runs under `umask 077`, so the destination and any
`-wal`/`-shm` sidecars created on the live database by that direct open are private; the
snapshot is then explicitly forced to `0600`. Both chmods fail closed through the existing
`set -Eeuo pipefail`/`on_error` path. The snapshot is taken before any clone mutation, so a
mode failure fails the run with the service and clone unchanged. No global umask is set;
the rest of the run keeps its current behavior.

**Cost.** One shell helper, two call sites, one extra `umask` line, and one `chmod`. The
snapshot contents, timing, `VACUUM INTO`, retention, and manual restore path are unchanged.
This is not encryption at rest, and root can still read the files. Run directories and
snapshots left by an earlier version are tightened by `npm run repair:upgrades` (D93).
The cutover sibling is covered by D94.

## D87. Maintenance opens share the owner-only database path

**Context.** D73 hardened `openDb` but left `src/server/src/maintenance/legacy-branches-cli.ts`
opening SQLite directly, because `openDb`'s `migrate`/`reconcile` would write to a live
brain and reset a `working` request to `idle`. That direct open never chmodded the
database or its sidecars, so a CLI run against an older store could leave the database or
sidecar files at `0644`.

**Decision.** `db.ts` owns a private `hardenDbFiles` sweep for `''`, `-wal`, `-shm`, and
`-journal`, reused by `openDb` after WAL is enabled. It also exports `openExistingDb`, which
tightens the database before SQLite opens it so new sidecars inherit `0600`, opens with
`{ fileMustExist: true }`, and sweeps again to repair sidecars already on disk. The helper
sets no pragmas and never migrates or reconciles, so maintenance cannot change a live
brain's schema or request state. The CLI calls it and keeps its own `busy_timeout`; it
selects the read-only open for a dry run (D95) and later opted out of the mode sweep there
(D111). A chmod failure propagates (fail closed) unless the caller explicitly passes
`harden: false` (D111).
`src/server/src` may contain `better-sqlite3`/`new Database` only in `db.ts`; a
source-scan test in `test/db.test.ts` enforces it. Test fixtures and the proof scripts are
exempt because they run on throwaway temp roots.

**Cost.** One more exported open path and a source-scan guard that must be updated
deliberately if a future maintenance command needs a different open mode. The dry run
uses the read-only option (D95) and skips the mode repair (D111); `--apply` still opens
read-write and hardens. This is not encryption at rest, and root can still read the files.

## D88. The Config page names the preserved settings file

**Context.** D76 copies an unusable `config.json` to a sibling
`config.json.invalid-<UTC stamp>` before the first save replaces it, but the only place
that names the copy is the server console and the error log. D85 puts recovered-settings
warnings on the Config page, yet the operator who resolves them by saving still has to
read server output to find the preserved original.

**Decision.** `SettingsStore` keeps the path of the copy made by its own save and exposes
it as `preservedPath()`, in memory for the life of the process. `GET` and
`PATCH /api/config` return it as `preservedPath` beside `path` and `warnings`; it is null
when no save has needed a copy, after a missing or valid load, and when the copy itself
failed so the save was refused. The Config page remembers the value from the load and from
every card's save response through the existing metadata helper, and shows a
non-dismissible `role="status"` notice below the recovery banner: the absolute path, a
warning that it may contain credentials, and a reminder to delete it after review. Only
paths cross the API; the store never reads the copy back, and no contents, secrets, or
metadata are added. The value is not a `config.json` key, and the single path is not
reconstructed across restarts; D103 lists the existing copies instead. D104 mirrors the
single-path notice for the global process editor, and D117 lists every process copy.

**Cost.** The notice can outlive a manual deletion of the copy and keeps naming it until
the page or server reloads. The Config page gains one small state field, one response
field on each endpoint, and one card; copying, opening, or pruning the file remains
separate work. D103 adds the cross-restart listing; the single `preservedPath` is still
per-process.

## D89. Notification event history has a configurable retention window

**Context.** `notification_event_deliveries` was pruned only once at notifier start with a
hardcoded 400-day age. That ignored settings changes until a restart, could not be
disabled or tuned, and deleted rows in every status, including a pending or in-flight row
that happened to be older than the cutoff. The outbox grows with every event signature and
channel, so operators need the same bounded history they already have for budget alerts.

**Decision.** Add `retention.notificationEventsDays` (default 400, `0` = keep forever, max
3650) and prune the outbox from the existing startup/hourly `DataRetention` pass. Delete
only terminal rows (`delivered`, `failed`, `skipped`) whose `created_at` is strictly
before `now - notificationEventsDays`, in 1000-row batches with an event-loop yield.
`pending` and `delivering` rows are never pruned; the notifier's crash recovery still
resets stale `delivering` rows on start. The cutoff is not capped at the current UTC
period: an event dedupe key is an epoch-anchored window of at most 1440 minutes, and
retention is whole days, so a terminal row old enough to prune cannot be the dedupe record
for an open window. Reuse `idx_notification_event_deliveries_created`; no table or index
change is needed. Each table reports its own result and one `retention.prune` failure, and
the old notifier-start prune and `NotificationEventDeliveryRepository.pruneBefore()` are
removed.

**Cost.** A terminal event row is history-only once its window passes: it disappears from
the delivery-history card and cannot be resent, which is the retention bound rather than a
new resend rule. `pending` rows stay until the notifier retries, fails, or skips them, so a
stuck pending row can outlive the window; that is deliberate because pruning live work
would race the drain. There is no rollup, per-channel window, manual prune, retention
status endpoint, or `VACUUM`.

## D90. An unusable process file is preserved before the first overwrite

**Context.** D76 preserved an unusable `config.json` before the first save, but explicitly
left `src/server/src/process/store.ts` alone even though it had the same
invalid-then-overwrite shape. `ProcessStore` falls back to a policy derived from the
master settings and leaves the file untouched while loading; the next
`PATCH /api/process` then replaces it, destroying the operator's prompts and policy
without a copy.

**Decision.** A load that cannot use the file marks `ProcessStore`: a non-`ENOENT` read
error, invalid JSON, or a `normalizeProcess`/`processSchema` failure. Before the first
save after such a load, the store re-reads the file and copies its exact bytes to a
sibling `process.json.invalid-<UTC stamp>` (with `:` and `.` replaced by `-`, and a
numeric suffix if that name exists). The copy uses `writePrivateFile` (`0600`) and never
overwrites an earlier copy. Loading still never writes; a clean or missing file never
creates a copy, the flag clears after one copy, and a corrected or removed file at save
time produces no copy. `patch()` loads before writing so a save that is the first
operation still preserves. A failed copy reports `process.backupFailed` and refuses the
save. Success warns once with both paths only; D104 exposes that path on
`GET/PATCH /api/process` and in the process editor.

**Cost.** D98 bounds the preserved copies to the five newest; before that they
accumulated until an operator deleted them. The snapshot is not encrypted, is never read
back, and is not repaired automatically. A file edited on disk after the process loaded
it follows the latest load attempt, so the copy is always the bytes being replaced.
D104 adds the editor notice that names this process's copy; a restart does not
rediscover earlier copies.

## D91. Webhook signatures version the timestamp with the body

**Context.** D55 signed only the raw webhook body. `X-APS-Timestamp` was sent but stayed
outside the HMAC, so a captured request could be replayed with any timestamp and a
receiver had no way to enforce freshness. The receiver example shipped later had to warn
that the timestamp proved nothing.

**Decision.** Keep `X-APS-Signature: sha256=<hex>` unchanged for compatibility and add
`X-APS-Signature-V2: t=<ms>,v2=<hex>` whenever a signing secret is set. `t` is the same
send-time millisecond value as `X-APS-Timestamp`; `v2` is HMAC-SHA256 over the exact ASCII
timestamp digits, a literal `.`, and the exact raw body. Every format is signed the same
way. Each attempt, including retries and Send test, uses the attempt's current clock, so
retries are fresh rather than stale. The receiver example requires V2, enforces a
five-minute window by default, and rejects stale or far-future timestamps. The old
body-only header and `verifyWebhookSignature` remain for older receivers and weaker
compatibility; legacy-only requests do not prove freshness. The same 16-256 character
secret signs both headers, with no setting, API, or storage change.

**Cost.** Every request computes one extra HMAC. Operators who only check the legacy
header stay replayable until they migrate, and clocks skewed by more than the tolerance
will reject valid deliveries. A replay inside the window still needs receiver dedupe on
authenticated body ids; the timestamp is not a nonce and the example intentionally adds no
seen-set. Removing the legacy header is a separate, breaking change.

## D92. Scorecard history is filtered by report generation time

**Context.** The Scorecards page grouped all persisted `cell_summaries` rows by cell and
asked for a fixed newest-10 or newest-25 per cell. Operators could not scope the page to a
recent stretch or page farther back; a cell whose latest report was older than the window
still looked current, and widening to "all" silently dropped rows behind the fixed limit.

**Decision.** Add optional `since` (inclusive `created_at`) and `before`/`beforeId`
(exclusive `(created_at, id)` keyset) filters to `GET /api/summaries` and
`SummaryRepository.list()`. The page defaults to the last 72 hours, offers
24h/72h/7d/30d/All, and requests 25 reports per cell plus one probe row to decide whether
to show **Load older**; the next page uses the oldest rendered report's `created_at` and
`id` as the cursor. The period filters by generation time, not `window_start`/`window_end`;
a report generated inside the period is shown even when its own window starts earlier.
The API has no default filter, so `MasterDetail`'s latest-five call and any other caller
keep today's behavior. The drawer is unchanged.

**Why keyset, not offset.** New reports are inserted at the head while an operator pages.
An offset would duplicate or skip rows; `(created_at, id)` is stable and `id` breaks ties
without a new column. The existing `idx_cell_summaries_created` and
`idx_cell_summaries_cell_created` indexes cover the predicates.

**Cost.** The page makes one request per cell and one extra row per page; no schema,
index, scheduler, retention, or report-content change. **All** is bounded by
`retention.cellSummariesDays` and still keeps one row per cell, so the page never implies
unlimited history. A flat cross-cell feed and a custom date picker are separate work.

## D93. Existing upgrade run directories and snapshots are tightened explicitly

**Context.** D86 made new `deploy/upgrade-vps.sh` runs owner-only, but evidence written
before that change is still `0755`/`0644` under the usual umask. Retention keeps only the
five newest terminal runs and never prunes a non-terminal one, so an old loose snapshot
can remain on disk indefinitely once upgrades stop. `repair:permissions` (D74) is limited
to `requests/`, and `prune:cutover` only removes `~/.aps-cutover/runs`.

**Decision.** Add `npm run repair:upgrades`, a built maintenance CLI
(`src/server/src/maintenance/repair-upgrade-permissions.ts` plus
`repair-upgrade-permissions-cli.ts`). It is a dry run by default and changes modes only
with `--apply`. With `--root DIR` (default `$HOME/.aps-cutover`) it scans only
`DIR/upgrades`, one level deep: it sets the `upgrades` directory and every direct run
directory to `0700`, and every top-level regular `db-backup.sqlite` to `0600`. It uses
`lstat`, never follows a symlinked run directory or snapshot, skips non-directory children
and non-regular snapshots, treats `ENOENT` as a skip, continues after other failures, and
exits 1 if any entry failed. It never deletes, reads file contents, or opens SQLite. The
`.aps-cutover` ancestor, `runs/`, `dist-backup/`, `node_modules.bak/`, and other files keep
their modes: the `0700` run directory protects the evidence, while the snapshot is
additionally `0600` because it may be copied out. The repair is an explicit post-upgrade
step, not a hook in `upgrade-vps.sh`.

**Cost.** Operators must run the repair once after the first fixed upgrade, and the built
CLI needs `npm run build` first, like `repair:permissions`. It is not encryption at rest,
root can still read the files, and `cutover-vps.sh` runs are covered by D94 and repaired
explicitly by D110. Snapshot contents are unchanged.

## D94. Cutover run directories are owner-only

**Context.** `deploy/cutover-vps.sh` created
`~/.aps-cutover/runs/<UTC>/` with a bare `mkdir -p` on both the detached launch and the
internal `--run --run-dir` path. Under the usual `umask 022`, `~/.aps-cutover`,
`runs`, and the run directory were `0755`, so any local account could read the cutover
evidence: `config-before.json`/`config-after.json`, `errors.log.before`,
`before.json`/`after.json`, `cutover.log`, `state`, `worktrees.before`, the copied
`cutover.sh`, the pre-build `dist/` tree, and `backup/systemd/` — the unit and drop-in
copies that are the only in-place rollback artifact. The run directory is the evidence
an operator reads after the detached turn dies with the old unit.

**Decision.** Mirror D86. `prepare_run_dir` runs `mkdir -p` under a local `umask 077`,
then forces the leaf to `0700`. It runs on both creation sites; the internal path's
`check_pruner` still runs first, so the existing "fails before creating the run
directory" contract is unchanged. A retried `--run --run-dir` tightens a directory left
at `0755`. A missing `~/.aps-cutover`/`runs` ancestor chain is created `0700`; existing
ancestors are never chmodded, matching D73/D86. `point_latest` also creates a missing
`~/.aps-cutover` under `umask 077`, because an internal run whose `--run-dir` is outside
the root would otherwise leave the `latest` symlink parent world-readable. Mode failures
fail closed through `set -Eeuo pipefail` and, inside `run_cutover`, `on_error`; the
detached launch fails before any service or config mutation. No global umask is set.

Directory-level `0700` is the protection boundary; individual evidence files and the
copied script keep their current modes, exactly as D86 chose for upgrades. There is no
`db-backup.sqlite` here, so no file-level `0600` rule applies.

**Cost.** One shell helper, two call sites, one root `mkdir` change, three tests, and
doc updates. Run contents, timing, names, retention, pruning, and the `latest` target are
unchanged. This is not encryption at rest, and root can still read the files. Run
directories left by an earlier version are tightened explicitly with
`npm run repair:runs` (D110); the shared `~/.aps-cutover` root, which a new install
already creates `0700`, is repaired by that command too (D120).

## D95. The legacy-branch dry run opens SQLite read-only

**Context.** D87 routed the maintenance `migrate:branches` CLI through
`openExistingDb`, but the dry run still opened the live database read-write and only then
set `query_only = ON`. A read-write WAL open can replay or checkpoint the WAL and needs
write access, so the default dry run was not non-mutating.

**Decision.** `openExistingDb` takes an options object with `readonly?: boolean`; the
default is unchanged read-write. It passes `readonly: true` to `better-sqlite3` (SQLite's
own read-only flag) rather than using `immutable=1`, which assumes no concurrent writer
and would be wrong for a live brain. `legacy-branches-cli.ts` opens with
`{ readonly: !options.apply }`, keeps `busy_timeout = 5000`, and drops `query_only`. The
owner-only `ensurePrivateFile`/`hardenDbFiles` sweep ran in both modes at the time; D111
later made the dry run skip it while `--apply` kept hardening and failing closed. The
guarantee is no database-content mutation: a
read-only WAL connection may still create an empty `-wal`/`-shm` or update `-shm` locks
through the wal-index, so it needs the same filesystem access as before. A database that
needs rollback-journal recovery now fails closed with SQLite's read-only-recovery error
instead of being mutated; operators can run `--apply` or open it once normally.

**Cost.** One option on the existing helper and one call-site branch. `--apply` keeps the
read-write open and remains the only path that writes `requests.branch`. D111 later made a
dry run work without ownership/chmod; this is not encryption at rest.

## D96. The brain's systemd unit is sandboxed and the lint gate pins the result

**Context.** The user unit that ships in `deploy/agent-process-segments.service` ran with
systemd's defaults; `systemd-analyze security --offline=yes --user` scored 9.2 UNSAFE. The
brain is a loopback server that also spawns PTYs, `git`, and user-controlled agent CLIs, so
the restrictive directives that usually raise that score (read-only home, private network,
syscall filtering) would break the product.

**Decision.** Add 18 reviewed directives to `[Service]`: `NoNewPrivileges`, `PrivateTmp`,
`ProtectSystem=full`, `ProtectKernelTunables`, `ProtectKernelModules`,
`ProtectControlGroups`, `ProtectKernelLogs`, `ProtectClock`, `ProtectHostname`,
`KeyringMode=private`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`,
`RestrictRealtime`, `RestrictSUIDSGID`, `LockPersonality`,
`SystemCallArchitectures=native`, empty `CapabilityBoundingSet` and `AmbientCapabilities`,
and `UMask=0077`. D114 later added `PrivateDevices=yes` and `ProtectProc=invisible`; the
unit now scores 3.8 OK on systemd 259.
`scripts/verify-systemd-unit.mjs` (already the `lint:unit` step) asserts the exact
reviewed `[Service]` values, rejects the known-breaking values in any accepted boolean
spelling after normalizing systemd's `0/1`, `no/yes`, `n/y`, `false/true`, `f/t`, and
`off/on` forms, and runs
`systemd-analyze security --offline=yes --user --threshold=48`, so an exposure above 4.8
fails `npm run lint`. The directive map is the primary guard; the ceiling also
catches new checks in later systemd versions. D114 rejected `ProtectHome=read-only`,
`ProtectSystem=strict`, and `ProcSubset=pid` with live evidence and deferred
`RestrictNamespaces` and `SystemCallFilter` until an authenticated Claude Code turn
exercises the real sandbox. `PrivateNetwork`, `PrivateUsers`, and `MemoryDenyWriteExecute`
stay off for the reasons commented in the unit.

**Cost.** In brain terminals, `sudo`/setuid escalation fails, `/etc`, `/usr`, and `/boot`
are read-only, `/tmp` is private, new files are `0600`, and 32-bit binaries do not run.
The security review needs systemd 250 or newer, so older Linux hosts fail `npm run lint`
(a documented, fail-closed choice). Existing installs must copy the new unit by hand
because `upgrade-vps.sh` refuses target commits that change it.

## D97. Spend-cap override retention is a configurable whole-period window

**Context.** D68 stored each hard-cap snooze in `spend_cap_overrides` and pruned rows
during every budget evaluation with a hardcoded 400-day age. That ignored settings
changes until a process restart, could not be disabled or tuned, ran on the 60-second
budget tick rather than the retention schedule, and reported failures as `usage.budgets`
with an `override-prune` phase instead of alongside the other table prunes.

**Decision.** Add `retention.spendCapOverridesDays` (default 400, `0` = keep forever, max
3650) and prune `spend_cap_overrides` from the existing startup/hourly `DataRetention`
pass. Delete rows whose `period_start` is strictly before the start of the UTC budget
month containing `now - spendCapOverridesDays`, in 1000-row batches with an event-loop
yield. The cutoff stays month-aligned: overrides are keyed and browsed by UTC budget
month, the month holding the cutoff is kept whole, and `idx_spend_cap_overrides_period`
already serves the scan, so no `created_at` index or migration is needed. Effective
history is therefore `days` to `days + 31` days rather than an exact age. The current
month is never pruned, and an active override can only exist in the current period. Every
row in an old period is deleted regardless of `revoked_at` or `expiry_handled_at`, exactly
matching the old prune at the default; an unhandled expiry marker older than the window
has long outlived every notification attempt. Remove `OVERRIDE_RETENTION_MS`,
`SpendCapOverrideRepository.pruneBefore()`, and the budget-evaluation prune; failures now
report one `retention.prune` record with the table, cutoff, and deleted count.

**Cost.** Override history disappears with its UTC month rather than at an exact age, and
there is no per-scope window, rollup, manual prune, retention status endpoint, or
`VACUUM`. The history route, state derivation, filters, ordering, and pagination are
unchanged.

## D98. Preserved process copies are bounded to the five newest

**Context.** D90 copied an unusable `process.json` aside before the first save, and its
cost left the copies unbounded. Repeated invalid loads and saves could fill the config
directory with owner-only snapshots, and a stale backlog could outlive the invalid file
that produced it.

**Decision.** After every successful `process.json` write, `ProcessStore` lists the
process file's directory for regular files whose names start with
`<process-basename>.invalid-` and keeps the newest five, deleting older ones oldest
first. Ordering parses the embedded UTC stamp and numeric suffix, so `-10` is newer than
`-2` even when several copies share a millisecond. The copy just written is always
retained, even if a clock change gives it an older-looking name. Directories, symlinks,
the live file, `config.json` copies, and unrelated names are never candidates. Pruning
runs only after the replacement file is written, so a failed copy or save deletes
nothing, and the same pass cleans a backlog left by an earlier version. A failed listing
or unlink is best-effort: it reports `process.pruneFailed` with the process path (and
failed copy path) and the save still succeeds. Loading still never writes; no startup
prune or pruning setting is added. D104 reports the path of the copy just written, which
this pass always retains; D117 reports every copy the directory still holds.

**Cost.** Only the five newest forensic copies are kept; older originals are deleted
without review on the next successful save. An undeletable copy can leave the count above
five until a later save retries, and the error log is the only diagnostic. This is not
encryption, and `config.json` copies remain governed by D76 and D88.

## D99. Documentation links are checked in the web test suite

**Context.** The Markdown gate checks syntax, not destinations. A renamed heading or a
moved screenshot would leave `README.md` and `docs/` with links that render on GitHub but
fail inside the in-app Help, which is the product surface for those pages.

**Decision.** `src/web/src/doc-links.ts` walks every `*.md` file the Markdown gate owns
and resolves inline links, images, reference definitions, and raw `<a>`/`<img>` tags. A
fragment must match an `extractHeadings` id from `src/web/src/docs.ts` exactly, so it is
the same h2/h3 slug Help renders; GitHub's slugger is not consulted because Help, not
GitHub, is where these pages are read. Fenced blocks and inline code are masked, external
schemes and bare `?query` targets are skipped, and nothing is fetched. Problems are
reported as `file:line: target — reason` and fail the web suite; `npm run check:docs`
runs that one file.

**Cost.** One module, one test file, and a package script. The check runs with `npm test`
rather than `npm run lint` because it reuses the app's TypeScript slugger: a standalone
`.mjs` lint step would need either a duplicate slug implementation or native TypeScript
imports, which the documented Node 22.13 floor does not guarantee. Manifest-aware checks
landed later in D113, image/non-Markdown asset checks were tightened in D125, and
external-link checks are the opt-in `npm run check:docs:external` from D124.

## D100. An opt-in heartbeat file covers a brain whose port is unreachable

**Context.** D46's migration guard combines the systemd unit, a Linux `/proc` scan, and
the brain's `/health` endpoint. None of those sees a brain in another PID or mount
namespace when its port is unpublished, a brain on another host that the migration host
cannot route to, or a non-Linux holder. The operator still needs to move the shared data
directory and SQLite file, and moving them under a live brain can corrupt sessions,
worktrees, and the database.

**Decision.** An opt-in `APS_BRAIN_LOCK=1` (`1`/`true`, legacy `SBOX_BRAIN_LOCK`) makes
the brain write `<dataDir>/brain.lock` at startup and atomically refresh it every 10 s
with its pid, host, port, and timestamps. `migrate-paths` treats a file whose **mtime** is
at most 60 s old as a live brain and refuses a real run; it warns in `--dry-run` and
proceeds with the existing `--allow-running` override. The mtime is observed by the
migration host, so a container or remote clock cannot make a live lock look stale;
`heartbeatAt` is only for the operator message. A fresh file blocks even if its JSON is
unreadable, because file existence and age are the evidence. A stale file and a
permission-denied file are notes and do not block, matching the `/proc` policy. Discovery
checks planned data directories, `~/.sandbox-harness`, `~/.agent-process-segments`, and a
non-blank `APS_DATA_DIR`/`SBOX_DATA_DIR`; `--brain-lock FILE` overrides it for a
nonstandard mount. The writer logs only the first failure of an episode and never stops
the brain.

The pinning constraint is the data directory: detection works only when the brain's
`dataDir` is a bind mount, volume, or network share visible to the migration host. The
alternative, a PID file in a runtime directory, would not cross a container boundary and
a pid is meaningless in another namespace. A file next to the SQLite database for a
DB-only shared volume is separate work.

**Cost.** The check is opt-in, so it only helps after the brain is upgraded and restarted
with the variable. A SIGKILLed brain leaves a file that blocks for at most 60 s; the docs
tell the operator to wait rather than bypass the guard. Two brains sharing one data
directory are unsupported: the last writer owns the file and either stop removes it. The
guard remains point-in-time and does not lock the paths, so a brain that starts between
the guard and the rename is still a race.

## D101. Manual upgrade pruning reuses the cutover pruner

**Context.** `deploy/upgrade-vps.sh` has configurable retention and a `--no-prune` opt-out,
but operators could only prune `~/.aps-cutover/upgrades` by invoking
`scripts/prune-cutover-runs.mjs` directly or deleting run directories by hand. The
pruner already supported `--kind upgrade`, including the `upgrades/` layout,
`upgrades/latest`, and the `rolled_back` terminal state.

**Decision.** Add `npm run prune:upgrades` as a thin alias for
`node scripts/prune-cutover-runs.mjs --kind upgrade`. It forwards extra flags after `--`
and keeps the pruner's 10-run/30-day/7-day-grace defaults rather than copying
`upgrade-vps.sh`'s `--keep-runs 5`; an operator passes `--keep-runs 5` to match the
automatic pass. The script's `--help` names the alias so its `--kind` default is not
misleading. The command needs no build and only touches the selected `upgrades`
directory. Docs cover the dry-run-first workflow, protections, data-loss warning, and a
cron example, and a test pins both package-script entries.

**Cost.** Two command names now address one script, and the manual defaults keep more
evidence than the automatic pass. There is no new scheduling, retention setting,
classification rule, or dependency, and cutover pruning is unchanged.

## D102. Process parse failures log a position-only reason

**Context.** `ProcessStore.load()` fell back to the derived default policy when
`process.json` was not valid JSON, but it reported the caught `SyntaxError` to the error
log and stderr. Recent V8 versions can format that message with a quoted slice of the
input (`Unexpected token 'a', "…" is not valid JSON`), and `process.json` holds
operator-authored prompts, markers, and notes. D70 already redacts the same leak for
`config.json`, whose contents are more sensitive still.

**Decision.** A `JSON.parse` failure in `ProcessStore.load()` is reported through
`jsonParseReason` from `util/json.ts`: `invalid JSON`, optionally followed by the
parser's position and line/column, built only from fixed words and the captured digits.
The sink receives a fresh `Error` with that message and context
`{ path, reason: 'invalid-json' }`, and `console.warn` prints the same reason instead of
`String(error)`. The read-failure branch, which reports an fs error such as `EISDIR` with
a path and errno but no file bytes, keeps its current form. Recovery, the
backup-before-save copy, and the five-copy prune are unchanged.

**Cost.** The log no longer shows the parser's own wording, so an operator debugging a
malformed file gets only a position; Node 20-style messages without a position suffix
collapse to `invalid JSON`. There is no file-content leak, and the preserved
`process.json.invalid-*` copy still holds the original bytes for inspection.

## D103. The Config page lists preserved settings copies across restarts

**Context.** D88 names only the copy the current process made. After a restart that path
is null even when `config.json.invalid-<UTC>` copies still sit next to the settings file,
so the notice disappears and the operator has to inspect the directory to find them.

**Decision.** `SettingsStore.preservedCopies()` scans the settings file's directory for
regular files whose names start with `<basename>.invalid-` and returns their absolute
paths newest first, ordered by the embedded UTC stamp and then the numeric collision
suffix. It is path-only and never reads a copy back. A missing or unreadable directory
returns an empty list without failing the config endpoint or logging, because this is an
optional read-only display path and a missing config directory is normal on a first run.
`GET` and `PATCH /api/config` return the list as `preservedCopies` beside `preservedPath`;
the Config page merges the two, deduplicating and keeping the current process's copy
first, and lists every path in the existing `role="status"` notice. The list is not
pruned or capped here: bounding the files is separate work.

**Cost.** Every config response now scans the settings directory. A legacy backlog is
listed in full until the separate pruning work lands, and a copy deleted after the page
loaded stays on screen until the next response or reload. The list is filesystem state,
not a `config.json` key, and it can include copies made by processes that are no longer
running.

## D104. The process editor names the preserved process file

**Context.** D90 copies an unusable `process.json` aside before the first save, and D98
bounds those copies to five, but only the server console and error log name the copy.
D88 and D103 already let the Config page show a settings copy; the global process editor
had no equivalent, so an operator who resolved an invalid process file by saving had to
read server output to find the original.

**Decision.** `ProcessStore` keeps `preservedFilePath`, set from the copy path returned by
`preserveUnusableSource()` after the copy is written, and exposes it as `preservedPath()`
in memory for the life of the process. `GET` and `PATCH /api/process` return it beside
`path`; it is null until a save creates a copy and stays at that path for later saves in
the same process. The Config page keeps the value from the load and from the process save
response, and passes it to the global `ProcessEditor`, which shows a non-dismissible
`role="status"` notice named "Preserved process file": the absolute path, a warning that
it may contain prompts or policy, and a reminder to delete it after review. The cell
editor does not show it because cell saves write `cells.process_json`, not `process.json`.
Only paths cross the API; the copy is never read back, and no contents or prompts are
added. The value is not a `process.json` key and is not reconstructed across restarts.
D98's copy, prune, and five-copy limit are unchanged; the named copy is the one just
written, which that save always retains.

**Cost.** The notice can outlive a manual deletion of the copy and keeps naming it until
the page or server reloads. A restarted process does not rediscover earlier process
copies through `preservedPath`, so the single-path notice disappears even when
`process.json.invalid-*` files remain; D117 lists them from the directory. Resolving a
copy never happened here and is still out of scope.

## D105. The legacy body-only webhook signature is removed

**Context.** D91 added `X-APS-Signature-V2: t=<ms>,v2=<hex>` next to the legacy
`X-APS-Signature: sha256=<hex>` so receivers could migrate without a flag day, and the
receiver example has required V2 since then. Keeping the compatibility header alive costs
a second HMAC per request and leaves a replayable path for any receiver that still checks
only the body. APS cannot observe whether receivers have migrated, so this is a deliberate
breaking change rather than a gated flip.

**Decision.** When a signing secret is set, APS emits only
`X-APS-Signature-V2: t=<ms>,v2=<hex>`; `X-APS-Timestamp` is still sent. The receiver
example drops `verifyWebhookSignature` and its body-only parsing, and requires V2 as
before. Operator and reference docs present V2 as the only signature. The migration note
tells operators to upgrade receivers before APS, which works because pre-removal APS
versions send both headers. There is no setting, environment variable, or dual mode.

**Cost.** A receiver that still verifies only `X-APS-Signature` breaks at the APS upgrade
with no toggle; a receiver that treats a missing signature as unsigned can accept
unauthenticated deliveries until it is fixed. Code copied from the old example's legacy
helper must move to V2. There is no data or config migration. `X-APS-Timestamp` remains an
unsigned informational header; removing it is separate.

## D106. The all-cells scorecard view loads one latest-per-cell feed

**Context.** D92 gave the Scorecards page generation-time filters and keyset paging, but
the all-cells view still fetched one `GET /api/summaries` page per cell. With N cells a
single load, Refresh, or period change made N summaries requests plus the cell list and
status. The page only needs each cell's newest report for its first render; older pages
are already per-cell keyset requests. A grouped variant that returned 25 reports per cell
would remove the request fan-out but keep the same multi-megabyte payload.

**Decision.** Add an additive `GET /api/summaries/latest-per-cell[?since=…&until=…]` returning
`[{ cell: { id, name }, summary, hasOlder }]`. `since` and `until` are the same inclusive
generation-time bounds as the existing list route. `SummaryRepository.latestPerCell()`
ranks in-range rows per cell with
`ROW_NUMBER() OVER (PARTITION BY cell_id ORDER BY created_at DESC, id DESC)`, keeps the
first two, and returns the first as `summary` with `hasOlder` set when the second exists.
Groups follow their newest report, so the response is already newest-first. The route
joins `cells.list()` to add the cell name and drops a summary whose cell no longer
exists. The all-cells view makes this one feed request plus the status request with the
selected bounds, does not fetch `/api/cells`, and does not request per-cell summaries
until the operator presses
**Load older**. That button still pages the selected cell through `/api/summaries` with
the D92 keyset. The focused-cell view stays unchanged; `GET /api/summaries` and
`/api/summaries/latest` keep their shapes for other callers.

**Cost.** The feed scans and ranks the in-range rows once, and its response carries one
report per cell instead of 25, so the initial payload no longer grows with history depth.
Older history is fetched only for the card an operator opens. There is no migration or new
index: `since` and `until` use `idx_cell_summaries_created` and retention bounds the
scanned rows; equal-`created_at` ties may sort in memory. `SummaryScheduler.status()`
initially still computed one `latest()` per cell internally; D119 replaces that with the
grouped query.

## D107. The Cell master drawer scopes its latest five reports by period

**Context.** D92 added a generation-time period filter to the Scorecards page and
deliberately left the Cell master drawer at the unfiltered latest five. Operators asked
for the same control in the drawer so they can widen from the recent window and see older
reports without leaving the drawer, while keeping the drawer a quick glance rather than a
second history browser.

**Decision.** The drawer reuses the page's range options through one shared
`ScorecardPeriod` module: `24h`, `72h` (default), `7d`, `30d`, and `All`. The selected
period scopes the whole Scorecard card, not just **Earlier scorecards**. The drawer asks
for `GET /api/summaries` with `limit=5` and an inclusive `since` (omitted for **All**), so
it shows at most the newest five reports generated inside the period. The expanded report
comes from the first row of that filtered list; the drawer stops calling
`/api/summaries/latest` so an out-of-period report cannot bypass the control. There is no
paging, probe row, or larger limit in the drawer; the Scorecards page remains the history
browser. A range change clears the previous list and shows a small loading state, and a
request token discards a late response for an older cell or period. The choice is not
persisted across drawer opens. **All** is bounded by `retention.cellSummariesDays`, which
always keeps the newest report per cell. This supersedes D92's "the drawer is unchanged"
sentence.

**Why not keep the unfiltered latest card above a filtered history.** A latest report
generated outside the selected period would contradict the control and make the empty
state ambiguous. The filtered list already contains the newest row, so the separate
`/latest` call is redundant here.

**Cost.** The drawer makes one summaries request per load with the existing index-backed
`since` predicate; there is no schema, API, scheduler, retention, or report-content
change. The drawer cannot show more than five reports, by design. The drawer renders only
the preset options; the Scorecards page adds its optional Custom segment to the same
control.

## D108. Scorecards custom ranges use inclusive local whole-day bounds

**Context.** D92 gave the Scorecards page five rolling presets. D106 routes the all-cells
first page through one latest-per-cell request, and D107 shares the preset control with
the drawer. Operators still could not ask for an arbitrary calendar window, such as a
specific week or a range that ends in the past, because the read paths had no upper bound
and the page had no date inputs.

**Decision.** Add a sixth **Custom** segment with native start and end date inputs. The
browser's local dates become inclusive bounds: start at local `00:00:00.000` and end at
local `23:59:59.999`, converted to epoch ms. `GET /api/summaries`,
`GET /api/summaries/latest-per-cell`, and their repository methods accept an optional
inclusive `until`, and it ANDs with `since`, `cellId`, the limit, and the
`(created_at, id)` cursor. `until` is not a cursor: `before` remains the exclusive keyset
bound, so paging inside a custom range keeps both the applied `since`/`until` and the
cursor. Selecting Custom prefills the start from the current finite preset (or the last
72 hours from All) and the end from today, then applies at once; subsequent edits need
**Apply**. Draft dates never affect Refresh or **Load older**, and the page reuses the
window that produced the visible page when paging. The all-cells feed and the focused-cell
list both receive the same applied window. Presets still compute a fresh rolling lower
bound on each load. The API places no ordering rule on `since` and `until`; an inverted
pair returns an empty list, while the UI rejects it before sending. The range is not
persisted across reloads, and the drawer keeps its preset-only control.

**Why local whole days.** The control is a date picker, not a datetime picker, and
operators read report history in local time. Parsing `YYYY-MM-DD` with `new Date(value)`
would use UTC midnight and shift the boundary by a day in negative-offset zones; building
the date from its local components avoids that. No new index is needed because the
existing `created_at` indexes cover both bounds.

**Cost.** Custom ranges are bounded by `retention.cellSummariesDays`, not by an artificial
cap, and a future end date simply includes everything up to now. Time-of-day precision,
timezone selection, URL persistence, and a custom range in the drawer are separate work.

## D109. The flat scorecard feed returns a server-owned page envelope

**Context.** The Scorecards page's **All cells** view shows one latest report per cell, so
its height grows with the number of cells. A single chronological stream is an alternative
when the latest-per-cell page gets long.

**Decision.** Add `GET /api/summaries/feed?limit=&since=&until=&before=&beforeId=` for an
opt-in **Flat** layout in the All cells view. It returns
`{ reports, hasMore, nextCursor }`, ranked `created_at DESC, id DESC` across cells, with
the same inclusive `since`/`until` bounds and paired `(created_at, id)` keyset cursor as
`/api/summaries`. The server clamps the page to 1–50 (default 25), fetches one probe row,
trims it, and returns the last row's cursor. **Grouped** (the latest-per-cell view) stays
the default and `/api/summaries` keeps its bare-array contract used by the drawer and
focused-cell history. The feed reuses the list WHERE/ORDER query through a non-clamping
helper so a 50-row page still gets a probe row. A report whose cell no longer exists is
kept and labelled with its raw id rather than dropped, so the rendered count matches
`hasMore`. The page captures the first page's window (`since`/`until`) and reuses it for
**Load more**, so a boundary report cannot age out between pages and a custom range keeps
its upper bound while paging. No schema or index change is needed;
`idx_cell_summaries_created` bounds the in-range scan.

**Cost.** The response carries 25 full reports in one payload, so it can be several
hundred KB; the flat layout asks for one request per page and keeps the previous rows in
memory. The flat view is All cells only; a focused cell stays grouped. The latest-per-cell
feed, per-cell **Load older**, and any paging beyond the flat page are unchanged.

## D110. Existing cutover run directories are tightened explicitly

**Context.** D94 made new `deploy/cutover-vps.sh` runs owner-only, but evidence written
before that change is still `0755` under the usual umask. `~/.aps-cutover/runs` and every
run directory created by an older script can be read by any local account, including the
`config-before.json`/`config-after.json`, `errors.log.before`, `cutover.log`, `state`, the
copied `cutover.sh`, the pre-build `dist/` tree, and `backup/systemd/` — the only in-place
rollback copy. Retention may keep those runs indefinitely once cutovers stop.
`repair:permissions` (D74) covers `requests/`, `repair:upgrades` (D93) deliberately covers
only `upgrades/`, and `prune:cutover` only removes runs.

**Decision.** Add `npm run repair:runs`, a built maintenance CLI
(`src/server/src/maintenance/repair-run-permissions.ts` plus
`repair-run-permissions-cli.ts`). It is a dry run by default and changes modes only with
`--apply`. With `--root DIR` (default `$HOME/.aps-cutover`) it scans `DIR/runs`, one
level deep (D120 adds `DIR` itself): it sets the `runs` directory and every direct run
directory to `0700`. It uses `lstat`, never follows a symlinked run directory, skips
non-directory children, treats `ENOENT` as a skip, continues after other failures, and
exits 1 if any entry failed. A missing `runs` is a successful no-op and is never created
(D120 makes only a missing root the no-op). It never deletes, reads file contents,
descends into `dist/` or `backup/`, or opens SQLite. The `latest` symlink and
`upgrades/` keep their modes; the shared root is repaired by D120.

Directory-level `0700` is the protection boundary; individual evidence files and the
copied script keep their current modes, exactly as D86/D93 chose for upgrades. Cutover
runs have no `db-backup.sqlite` that may be copied out, so no file-level `0600` rule
applies. The repair is an explicit post-cutover step, not a hook in `cutover-vps.sh`.

**Cost.** Operators must run the repair once after the first fixed cutover, and the built
CLI needs `npm run build` first, like `repair:permissions` and `repair:upgrades`. It is not
encryption at rest, and root can still read the files. Run contents, timing, names,
retention, pruning, and the `latest` target are unchanged.

## D111. The legacy-branch dry run skips the owner-only repair

**Context.** D87/D95 kept the `openExistingDb` chmod sweep in both modes, so
`npm run migrate:branches --dry-run` failed with `EPERM` before reading anything whenever
the database was owned by another user. A read-only operator inspecting a shared brain
copy or a snapshot could not get the branch plan. The run only needs read access; the
chmod is a defensive repair, not a requirement for reading.

**Decision.** `openExistingDb` takes `harden?: boolean`, default `true`. Callers that keep
the default still run `ensurePrivateFile` before the open and `hardenDbFiles` after it and
still fail closed on a chmod error. `legacy-branches-cli.ts` passes
`harden: options.apply`: a dry run is `{ readonly: true, harden: false }` and performs no
chmod on the database, `-wal`, `-shm`, or `-journal`; `--apply` is
`{ readonly: false, harden: true }` and is the only path that writes `requests.branch`.
The dry run still uses SQLite's read-only flag, never `immutable=1`, and the
no-content-mutation guarantee from D95 is unchanged. Read access to the database and any existing
sidecars is still required; the option does not bypass filesystem permissions, and a
`0600` database owned by someone else remains unreadable. `openDb` on the next brain start
and `--apply` still repair loose modes. A WAL database whose `-shm` is absent in a
non-writable directory still needs the wal-index and fails with
`SQLITE_READONLY_DIRECTORY`; that is separate work.

**Cost.** A dry run no longer repairs loose modes on an owned database; `openDb` and
`--apply` do. A database the caller cannot chmod keeps its current privacy, which the
owner controls. This is not encryption at rest.

## D112. The web stress harness runs the real suite under CPU hogs

**Context.** The parallel-load hardening in `942fb341` proved its 10 s query and 30 s
case budgets with an ad-hoc shell snippet: four `while :` loops plus one
`NODE_ENV=test npx vitest run`. The snippet was never committed, so re-verifying the
budgets means reconstructing it by hand, and it cannot catch the three ways a load proof
lies: a hog dies and the run is no longer loaded, Vitest crashes or times out and leaves
no results while the shell still exits 0, and an interrupted run leaves busy loops
burning a core forever.

**Decision.** Add `npm run test:web-stress` (`scripts/web-stress.mjs`, helpers under
`scripts/web-stress/`). It runs `npm test --workspace src/web` `--runs` times (default 3)
sequentially, with `--hogs` busy-loop Node children (default 4) alive for the whole run.
Each iteration runs Vitest's `verbose` and `json` reporters, with the report written to
an absolute `--outputFile.json` path because npm runs the workspace script with cwd
`src/web`. The iteration fails on a non-zero exit, `success !== true`,
`numFailedTests > 0`, a missing/empty/unparsable/zero-test report, or the per-iteration
timeout (600 s). The run also fails when a hog exits early. Exit codes are 0 pass, 1
failure, 2 usage, and 130/143 on SIGINT/SIGTERM.

Each iteration runs under `scripts/web-stress/suite-supervisor.mjs`, spawned `detached`
so it is the session and process-group leader and npm, its shell, and the Vitest workers
share that group. The runner signals the recorded group on a timeout or interrupt. The
supervisor also polls `process.ppid` against the runner pid passed at spawn and SIGKILLs
its own group when the runner disappears, so a `SIGKILL` of the runner cannot leave the
suite running; hogs have their own `process.ppid` watchdog for the same reason. The
`aps-web-stress-hog` marker keeps a leaked hog findable, and the default log directory is
an `aps-web-stress-*` mkdtemp under `TMPDIR`, so `clean-test-tmp.mjs` reclaims one left by
a crash.

**Cost.** The default run is several minutes of full-suite work with four cores
oversubscribed, so it is manual only: not in `npm test`, not in either CI workflow. It
adds no Vitest cases or files (the guarded totals in `AGENTS.md`, `README.md`, and
`docs/02-status.md` stay unchanged); its guard is a `node:test` file in `test:e2e-env`.
Windows is not a goal (process groups are POSIX), and a filtered `--only` run is not a
full-suite proof.

## D113. Served Help links are checked against the manifest

**Context.** The D99 link gate proves a target exists in the repo, but not that Help can
render it. Help rewrites every local `*.md` link to `?help=<basename>` and the server 404s
any slug the manifest does not list, so a served page could link `docs/05-plan.md` or
`AGENTS.md` and pass the gate while dead-ending the reader inside Help.

**Decision.** `src/server/src/docs/manifest.ts` is the single manifest authority:
`DocsService` serves it and `src/web/src/doc-links.test.ts` imports it. `checkHelpLinks`
validates every link on a manifest-served page with the SPA's own `resolveDocHref` and
`slugForDocPath` rewrite, requires a direct `.md` link to resolve to the same source its
slug serves (so a same-named file elsewhere cannot masquerade), and validates literal
`?help=<slug>#fragment` targets. Served images and local non-Markdown links must resolve
to a regular `docs/screenshots/**` file with a type in `src/server/src/docs/assets.ts`, and
`resolveDocImage`/`resolveDocHref` must map it to the exact `/api/docs/assets/...` URL for
that repo-relative path (D125). `manifestProblems` enforces unique lowercase slugs,
existing Markdown sources, and `slugForDocPath(source) === slug`. Internal-only notes
never render in Help, so they stay unconstrained; served pages refer to them as inline
code or absolute GitHub URLs. Runtime behavior is unchanged: the service still filters
missing sources and returns an empty list when `docs/` is absent.

**Cost.** One pure module, two checker exports, and cases in the existing docs-gate test
file. External URLs are D124 and SPA-authored Help links D123; missing and fragment
targets remain the base link gate's findings. The shared screenshot type table and stricter
asset identity/type checks arrived in D125.

## D114. Deeper systemd sandboxing is decided by a live probe, not by the score

**Context.** D96 deliberately excluded seven directives that could break PTYs, `/proc`
readers, agent-CLI sandboxes, syscalls, or writable repos, and noted that evaluating them
needs a live run. The exclusion list had no repeatable test, so a later "raise the score"
edit could either break the brain or silently stay conservative forever.

**Decision.** Add `scripts/systemd-sandbox-probe.mjs` (`npm run probe:sandbox`), a manual
proof script that boots the built brain in a transient `systemd-run --user` unit with the
shipped `[Service]` sandbox block plus one candidate directive and drives the real
surfaces: `/health` and the SPA, a `node-pty` terminal (`git status`, `ps`, `free`, `top`,
`/proc` reads, `$HOME`/`/tmp`/data/outside-repo touches, `systemctl --user`, a nested
`systemd-run --user`, and `npm run repair:permissions -- --dry-run`), a clarify turn with
each available harness, and git worktrees for a repo inside and outside the fake home.
Every writable path lives under one run root derived from `--root`, `%h` is substituted
with `<root>/home`, inherited `APS_*`/`SBOX_*` are scrubbed by `buildProbePins`, and the
unit is stopped and collected on every path. The probe copies the invoking user's local
OpenCode/Claude state into the fake home so a real turn can authenticate; that copy stays
under the run root and is deleted unless `--keep` is set.

On systemd 259 (kernel 7.0.0-38-generic, Node 24.22.3, OpenCode available, Claude Code
absent), the control run passed every check except the skipped Claude turn, and the seven
candidates resolved as:

| Candidate | Result | Evidence |
| --- | --- | --- |
| `PrivateDevices=yes` | **ADOPT** | PTY create/echo/close, the OpenCode turn, and all terminal commands pass |
| `ProtectProc=invisible` | **ADOPT** | `ps aux`, `ps -ef`, `top -b -n 1`, `/proc/self/status` pass |
| `ProcSubset=pid` | **REJECT** | `ps=1` and `free=1`; `/proc/meminfo` is missing inside the unit |
| `RestrictNamespaces=~user` | **DEFER** | `unshare -U` is blocked (the expected signature), but `turn:claude` skipped because no Claude binary was available |
| `SystemCallFilter=@system-service` | **DEFER** | Node, npm, git, the PTY, and the OpenCode turn pass; `turn:claude` skipped |
| `ProtectHome=read-only` + `ReadWritePaths=` | **REJECT** | `touch $HOME/...` fails with `Read-only file system`; home target repos lose worktrees |
| `ProtectSystem=strict` + `ReadWritePaths=` | **REJECT** | `touch` in the outside repo (`/srv`) fails; target repos outside the allow-list break |

**Re-run, 2026-11-27 (`204d9c8`).** The run used systemd 259, Node 24.22.3, and OpenCode
2.3.2 on kernel 7.0.0-38-generic. A cached Claude Code **2.1.330 (Claude Code)** binary
was present, but the host had no `~/.claude.json`, no `~/.claude/.credentials.json`, and
no `ANTHROPIC_*`/`CLAUDE_*` environment. A direct `claude -p` with that binary returned
`is_error: true` and `result: "Not logged in · Please run /login"`. The probe's control
passed every check except `turn:claude` **SKIP** (`claude has no local state to seed a
turn`), then both candidates ran and remained **DEFER**:

| Candidate | Result | Evidence |
| --- | --- | --- |
| `RestrictNamespaces=~user` | **DEFER** | `boot`, `namespace` (user namespaces blocked), and `turn:opencode` pass; `turn:claude` SKIPs because the probe has no authenticated state to seed; `detach=0` |
| `SystemCallFilter=@system-service` | **DEFER** | `boot`, `terminal`, `repair`, `worktree:home`, and `turn:opencode` pass; `turn:claude` SKIPs for the same reason; `detach=0` |

No unit line, lint map, ceiling, or quoted score changed. The exact missing evidence is a
real, seedable Claude Code login; a binary on `PATH` or in the npm cache is not enough.

Adopt `PrivateDevices=yes` and `ProtectProc=invisible` in the unit and in
`HARDENING_REQUIRED`; reject `ProcSubset=pid`, `ProtectSystem=strict`, and
`ProtectHome` booleans with `read-only`/`tmpfs` in `HARDENING_FORBIDDEN` by normalizing
every accepted boolean spelling; leave
`RestrictNamespaces` and `SystemCallFilter` out of both maps until an authenticated
Claude Code turn exercises the sandbox. The measured exposure is **3.8**, so
`SECURITY_THRESHOLD` drops from 55 to **48** (the
smallest tenth at least 1.0 above the score), and the unit gate now rejects more than one
assignment of a list directive such as `ReadWritePaths=` so a duplicate line cannot widen
a reviewed list. The probe stays manual: it needs a user manager, the built tree, literal
agent CLIs, and network auth, so it is not in `npm run lint`, `npm test`, or CI; only its
pure helpers and `buildProbePins` are guarded by `node:test` (`test:e2e-env`).

**Cost.** `PrivateDevices=yes` removes sound, input, and raw block/character devices from
the service's `/dev`; PTYs and standard tty devices remain. `ProtectProc=invisible` hides
other users' processes, so a brain terminal can no longer inspect another login. The probe
is slow (a real turn per candidate), copies local agent state into the run root, and
depends on the host's CLI auth; a missing or unauthenticated Claude Code defers the
namespace and syscall verdicts. The five rejected/deferred directives keep their previous
behavior, and a changed unit still installs by hand because `upgrade-vps.sh` refuses
target commits that edit it.

## D115. An unusable process file is reported once per distinct state

**Context.** `ProcessStore` caches only a successful load, so while `process.json` is
unusable every `get()` reads it again. That re-read is deliberate: a corrected file is
picked up without a restart. But the report was not deduped, so the same broken file
appended a `process.unreadable` or `process.invalid` row and printed a `console.warn` on
every master bucket tick and every `GET /api/process`, burying everything else in the
error log. Caching the failure would silence the noise but also hide a correction until a
restart, which is why the settings store's approach does not fit here.

**Decision.** `ProcessStore` keeps an in-memory signature of the last unusable state it
reported: the failure kind, its detail (the `jsonParseReason` text, the zod message, or
the fs error), and, when the file could be read, a SHA-256 of its bytes. A failure whose
signature matches the previous one returns the fallback without touching the error sink or
`console.warn`; a new signature reports once. A missing file and a successful load clear
the signature. Every load still reads and validates the file and still sets
`preserveSource`, so the atomic write, the backup-before-save copy, and the five-copy
prune are unchanged. The signature is never logged and the raw bytes are not retained in
it.

**Cost.** While an identical unusable state persists, the log shows one row instead of
one per tick, and the same applies to the stderr warning; a restart reports the
still-broken file once. Operators editing an unusable file get a fresh report because the
byte identity changes. A corrected file is read on the next `get()` and then cached;
D128 revalidates an already-valid file on change, so later edits no longer need a
restart, while the digest is still computed only on a failed load and only on the small
operator file.

## D116. The redundant unsigned webhook timestamp header is removed

**Context.** D91 added `X-APS-Signature-V2: t=<ms>,v2=<hex>` and put the send-time
timestamp inside the HMAC. D105 removed the legacy body-only `X-APS-Signature` but kept
`X-APS-Timestamp` as an unsigned informational header. That header duplicates the signed
`t` when a secret is set, while without a secret anyone can set it, so it cannot support
freshness or replay rejection. Keeping it also leaves a second, untrustworthy timestamp
next to the authoritative one and forces every receiver doc to explain the difference.

**Decision.** APS stops sending `X-APS-Timestamp` on every webhook path: budget alerts,
event notifications, retries, resends, and Send test. The send-time timestamp is only the
signed `t` inside `X-APS-Signature-V2`. JSON bodies keep their own `occurredAt` /
`alert.createdAt` fields, and a request without a saved secret carries no send-time
header. The receiver example is unchanged because it never read the header. There is no
setting, environment variable, or dual mode.

**Cost.** A receiver that logs or branches on `X-APS-Timestamp` must switch to V2's signed
`t` or the JSON body fields at the APS upgrade. This is a deliberate breaking change like
D105, with no data or config migration. Freshness for unsigned deliveries was never
verifiable, so nothing that could be trusted is lost.

## D117. The process editor lists preserved process copies across restarts

**Context.** D104 names only the copy the current process made. After a restart that path
is null even when `process.json.invalid-<UTC>` copies still sit next to the process file,
so the notice disappears and the operator has to inspect the directory to find them.
D103 already solves the same problem for `config.json` copies.

**Decision.** `ProcessStore.preservedCopies()` delegates to the shared
`listPreservedCopies` helper with `newest` set to the copy this process made. It scans the
process file's directory for regular files whose names start with
`<basename>.invalid-`, returns their absolute paths newest first by embedded UTC stamp
and then numeric suffix, and pins the current copy first when it is present, even if the
clock moved backwards. It never reads a copy back, caps nothing, writes nothing, and
prunes nothing. A missing or unreadable directory returns an empty list without console
output or an error-log entry, because this is an optional read-only display path; the
save-time prune keeps its existing `process.pruneFailed` reporting. `GET` and
`PATCH /api/process` return the list as `preservedCopies` beside `preservedPath`. The
Config page stores it from the load and from the process save response, merges the
current path first, deduplicates, and passes the merged list to the global
`ProcessEditor`, which shows a non-dismissible `role="status"` notice named "Preserved
process files": every path, pluralized heading/caption, and the existing warning that the
files may contain prompts or policy. The cell editor still shows no notice because cell
saves write `cells.process_json`, not `process.json`.

**Cost.** Every process response now scans the config directory. A legacy backlog is
listed in full until the next successful save prunes it, and a copy deleted after the
page loaded stays on screen until the next response or reload. The list is filesystem
state, not a `process.json` key, and it can include copies made by processes that are no
longer running. D98's copy, prune, and five-copy limit are unchanged.

## D118. Scorecards custom ranges accept a local time of day

**Context.** D108 gave the Scorecards page an inclusive custom start/end date range and
deliberately left sub-day windows out: the control was a date picker, so every window
started at local midnight and ended at the last millisecond of the end date. Operators
asking for a shift-sized window had no way to express it.

**Decision.** The Custom panel keeps its two native date inputs and adds two native
`<input type="time">` inputs with `step=60`, prefilled to `00:00` and `23:59`. The start
instant is exact at the selected local minute (`:00.000`); the end instant includes the
whole selected minute through `:59.999`, so the untouched defaults reproduce D108's
whole-day bounds exactly. Blank or cleared times fall back to those defaults.
`customWindow` builds both instants from local date/time components, rejects values that
do not round-trip through the local constructor (invalid dates and DST gaps), and rejects
only an end minute earlier than the start minute; equal minutes are valid. The panel still
applies only on **Apply**, shows the applied local range in its helper copy, and keeps the
existing `since`/`until` request, paging capture, cell scoping, and grouped/flat behavior.
The Cell master drawer keeps its preset-only control; timezone selection and URL
persistence remain separate work.

**Why minute precision.** `datetime-local` would have replaced the date inputs and their
labels; two time inputs preserve the existing control. An inclusive end minute is what
makes 00:00/23:59 identical to D108's bounds, including reports generated during the
final minute. Building from components avoids the UTC shift of `new Date('YYYY-MM-DD')`.

**Cost.** No API, schema, scheduler, or retention change: the three summary reads already
take inclusive epoch-ms bounds. Two inputs and a stricter pure helper are the only UI
surface; a custom range can now be as narrow as one minute. D108 remains the record of the
date-only version; this decision supersedes its note that time-of-day precision is
separate work.

## D119. Summary status aggregates from one latest-per-cell query

**Context.** `GET /api/summaries/status` is polled by the web UI and calls
`SummaryScheduler.status()` when no cell is selected. That method mapped `statusFor()`
over `cells.list()`, and each `statusFor()` performed a `cells.require()` plus a
`summaries.latest(cellId)` point lookup; it then iterated the same cells again and called
`latest()` a second time for `lastRunAt`. A status read therefore cost about two latest
queries plus one cell lookup per cell, even though the grouped `latestPerCell()` query
already existed for the Scorecards all-cells feed. D106 deferred replacing this path.

**Decision.** `status()` reads `settings.get().summary` once and `cells.list()` once. When
the cell list is non-empty it calls `summaries.latestPerCell()` exactly once, builds a
`cellId -> Summary` map from the groups (`hasOlder` is ignored), and formats every cell in
the snapshot through a private `cellStatus(cellId, latest, settings)` helper shared with
`statusFor()`. `statusFor()` keeps its current contract: it still requires the cell and
performs one single-cell `latest()` point lookup. An empty board skips the summary query
entirely. Aggregation iterates the cell snapshot, never the grouped result, so an orphan
summary for a deleted cell cannot appear. The `nextRunAt`, `lastRunAt`, `running`,
`lastError`, and enabled/interval/window fields keep their exact formulas and values.

**Why the grouped query rather than a narrower MAX query.** `latestPerCell()` already
encodes the `(created_at DESC, id DESC)` ordering used by `latest()`, so status cannot
disagree with the per-cell route on timestamp ties. It also avoids a second repository
method and keeps the scan loop and single-cell paths untouched.

**Cost.** An all-cells status read now scans and ranks the retained summaries once
(bounded by `retention.cellSummariesDays`) instead of issuing 3N indexed point queries;
the single-cell status route remains one indexed lookup. The response shape, route
validation, schema, retention, and web client are unchanged. D132 replaces the scan
loop's separate per-cell lookups with the same grouped query.

## D120. The shared cutover root is owner-only

**Context.** D94 made `~/.aps-cutover/runs/<UTC>/` owner-only and D110 added
`repair:runs` for older run directories, but both deliberately left the shared
`~/.aps-cutover` root at its existing mode. A new install already gets a `0700` root
because `prepare_run_dir` and cutover's `point_latest` create the ancestor chain under
`umask 077`; an install that predates that change can keep a `0755` root indefinitely.
The `0700` children protect run and snapshot contents, but a world-readable root still
lets any local account list `runs/` and `upgrades/` names and resolve the `latest`
symlink target. An operator who ran both repairs could reasonably assume the whole
evidence tree was owner-only. `upgrade-vps.sh` also had one creation gap: its internal
`--run --run-dir` path could reach `point_upgrade_latest` with the root still missing, and
that helper used a bare `mkdir -p`, creating the root and `upgrades/` at `0755` under the
usual umask. D137 closed the remaining ordering gap on that path: an
already-up-to-date run linked `latest` before creating the root.

**Decision.** The shared `~/.aps-cutover` root is `0700`, the same boundary as its
children. A new root is created `0700` by both deploy scripts: `upgrade-vps.sh` now runs
`point_upgrade_latest`'s `mkdir -p` under a local `umask 077`, and `cutover-vps.sh` is
unchanged. Neither script gains a chmod of an existing root; silently changing an
operator's shared directory on the next run would violate the "existing ancestors are
left alone" rule from D73/D86/D94. Instead, both existing dry-run-first repairs own the
root: `npm run repair:runs` (D110) inspects `--root` itself before `runs/`,
`npm run repair:upgrades` (D93) inspects `--root` itself before `upgrades/`, and each
tightens a real directory to `0700` in its normal pass. That means either command fixes
an old root, so an upgrade-only host does not have to remember the cutover repair.
`latest` needs no separate change: on Linux a symlink's mode is ignored, and the `0700`
root plus the `0700` target run directory already block traversal and resolution.

A symlinked root is not chmodded, so a relocated tree is left for the operator to
tighten, while its `runs/` or `upgrades/` tree is still scanned through the link. A
non-directory root and the filesystem root (`--root /`) fail closed in the engine; both
CLIs also refuse a resolved root equal to the current user's home directory before any
inspection or chmod, so `--apply --root ~` cannot tighten the real home.

**Why not a new command.** A dedicated `repair:cutover-root` would duplicate the three
existing dry-run repairs' argument handling and output for one chmod, and the two
evidence repairs already own the root's children. Leaving the root `0755` and documenting
it was rejected because the name and symlink-target leak is real and new installs already
use the tighter boundary.

**Cost.** One more directory in each evidence repair and one explicit run for an old
install; either command is sufficient. No run contents, retention, pruning, `latest`
target, or child mode changes. This is not encryption at rest; root can still read the
files.

## D121. Maintenance permission repairs share one engine and CLI core

**Context.** `repair:permissions` (D74), `repair:upgrades` (D93), and `repair:runs`
(D110/D120) each carried a copy of the owner-only chmod engine: the `0700`/`0600`
decision, the `lstat`/`stat` and kind checks, symlink refusal, the `ENOENT`-as-skip
rule, the dry-run accounting, the report loop, argument parsing, the exit code, and the
direct-run bootstrap. The cutover engines imported the requests engine only for
`PRIVATE_*_MODE`/`RepairAction`, and the cutover CLIs imported its `formatMode`. A fix
applied to one repair could silently miss the other two, and the security-sensitive
`chmod` logic had three homes.

**Decision.** Move the engine to `src/server/src/maintenance/permission-repair.ts`
(`PermissionRepair`, both modes, the entry/result types, `formatMode`) and the CLI core
to `repair-cli.ts` (`parseRepairArgs`, `printRepairReport`, `repairExitCode`,
`runDirectly`). The three engines now only describe their tree; the three CLIs only hold
their usage text, default target, and missing-root messages. Commands, flags, report
lines, order, exit codes, and traversal are unchanged. The root rules stay explicit
options instead of silent unification: `repair:permissions` refuses a symlinked
`requests/` root (`lstat`) and records a session dir that vanishes between `readdir` and
`lstat` as a skip; the cutover repairs use `lstat`, both skip a symlinked cutover root
while refusing a symlinked `runs/` or `upgrades/` (D120), and missing children are
silent. All three therefore refuse a symlinked scan root (`requests/`, `runs/`,
`upgrades/`); a relocated cutover root is the only symlink they scan through, and only
to reach that child. D135 removed the scanner's `follow` mode, so no repair can chmod
through a root symlink.
`src/server/test/repair-permissions.test.ts` guards the split: only
`permission-repair.ts` may mention `chmodSync`, every engine constructs
`PermissionRepair`, and every CLI imports the shared core.
`src/server/test/permission-repair.test.ts` covers the policy seam directly: a missing
root under every symlink mode, refused/skipped symlinked roots, and the
silent-versus-vanished child rule.

**Amendment (follow-up).** The two cutover CLIs now also share the bootstrap:
`parseCutoverRepairArgs`/`runCutoverRepairCli` in `repair-cli.ts` own the default
`$HOME/.aps-cutover` root and the parse/help/unsafe-root/missing-root/notice/report/exit
sequence. `repair:runs` and `repair:upgrades` pass only their usage text, engine,
missing-subtree name, and skip detail. `repair:permissions` stays on the shared
primitives because its post-parse `loadConfig()` resolution has a distinct error path.
Commands, flags, output, exit codes, and traversal are unchanged.

**Amendment 2 (permissions bootstrap).** `runRepairCli` now owns that sequence for all
three repairs; `runCutoverRepairCli` is a preset over it. `repair:permissions` passes a
`target` resolver that returns the explicit `--data-dir` or `loadConfig().dataDir` and
prints the config error itself, so that failure still emits one message with no usage
dump. It deliberately has no home/root guard: it chmods `<dataDir>/requests`, never the
`--data-dir` path itself, so `--data-dir ~` remains valid. Commands, flags, output, exit
codes, and traversal are unchanged.

**Cost.** Two new modules, one structural guard test, and one focused policy-seam test
file. A future repair must use the shared scanner; the guard fails if it imports
`chmodSync` directly. Changing either root rule is a separate decision; the symlinked
`requests/` root rule landed in D135. The shell `chmod` in
`deploy/upgrade-vps.sh`/`cutover-vps.sh` is unchanged and cannot share this code.

## D122. The stress harness covers the server suite too

**Context.** `npm run test:web-stress` (D112) proves the web suite under four CPU hogs,
but the server suite carries the explicit 30 s budgets for the cutover/upgrade cases and
the process-heavy `deploy/*.sh` fixtures. Re-verifying those under load meant editing the
web-only workspace constant or reconstructing a shell recipe, and a copy of the runner
would let the two stress paths drift on the fail-closed rules.

**Decision.** `scripts/web-stress.mjs` gains `--suite web|server` (default web) and
`npm run test:server-stress` passes `--suite server`. A pure
`scripts/web-stress/suites.mjs` holds the workspace, label, log prefix, and hog marker
for each suite; `suiteArgs` builds the common `npm test --workspace <suite> --
--reporter=verbose --reporter=json --outputFile.json=<abs>` argv. Both suites use the
same 3 runs x 4 hogs x 600 s defaults, the same
`buildPinnedEnv(process.env, { NODE_ENV: 'test' })`, sequential iterations, and the same
fail-closed report and exit-code rules. Both suites run under D112's
`suite-supervisor.mjs` group leader, so a `SIGKILL` of the runner reaps the npm/Vitest
group for either workspace. Server output is `server-stress:`, the default log dir is
`aps-server-stress-*`, and the hog marker is `aps-server-stress-hog`; web values are
unchanged. There is no `all` mode: `npm test` already composes the suites, and one stress
command per suite keeps the logs and labels clear.

**Cost.** One more registry module, one CLI flag, one npm script, and guard cases; no
Vitest case or file changes, so the guarded totals stay unchanged. It is manual only:
not in `npm test`, not in either CI workflow. The suite registry only supplies the
workspace, labels, and argv; the process-group spawn and supervisor behavior are shared
with web.

## D123. SPA Help targets are checked against the manifest

**Context.** D99 and D113 prove that Markdown links and Help-served pages resolve, but the
SPA's own Help affordances are TypeScript constants and literals. A manifest rename or a
typo in `src/web/src/links.ts` or `HelpPanel.tsx` turned a Help link into Help's "Page not
found" without failing any gate.

**Decision.** `src/web/src/links.ts` declares `HelpTarget` plus `GETTING_STARTED_HELP`,
`VERIFY_WEBHOOK_SIGNATURES_HELP`, and the `SPA_HELP_TARGETS` registry; `helpHref` accepts a
target so a slug and anchor cannot be paired by accident. `HelpPanel`, `App`, and
`ConfigPage` use those constants, and `docs.ts` derives its README-to-`getting-started`
alias from `GETTING_STARTED_HELP`. `checkSpaHelpLinks` in `src/web/src/doc-links.ts` is the
gate, driven from the docs-gate test: it requires each declared slug to be a
`HELP_MANIFEST` entry and each non-null anchor to be an `extractHeadings` id of that
entry's source, then scans non-test `src/web/src` sources for a quoted manifest slug or a
literal `?help=<slug>` URL. The scan takes its slug set from the manifest, so a new
hard-coded target fails without editing the gate, and a missing manifest source stays
`manifestProblems`' finding rather than an anchor error.

**Cost.** One registry, one checker, and fixture cases in the existing docs-gate test
file; no runtime behavior, dependency, or manifest change. The SPA scan is a text guard,
not a parser: it catches quoted slug literals (comments included) but not a slug assembled
at runtime. External URLs are D124; image/non-Markdown targets are checked by D113/D125.

## D124. External documentation links are checked on demand

**Context.** D99's gate resolves local links but deliberately skips external schemes, so
link rot in GitHub or vendor URLs is invisible. CI must stay deterministic and offline,
and third-party hosts rate-limit or reject `HEAD`.

**Decision.** `scripts/check-external-links.mjs` (`npm run check:docs:external`) reuses
the shared extraction in `src/web/src/doc-links-core.mjs` (D99's parser, now with
`isExternalHref`), checks `http:`/`https:` and protocol-relative destinations, strips
fragments, and probes each unique canonical URL with `HEAD` and a descriptive user agent.
It falls back to `GET` only for a non-rate-limit `403`, `405`, or `501`. Defaults are
10 s per request and 4 in flight; `--root`, `--timeout-ms`, and `--concurrency` override
them. `404`/`410`, DNS failures, timeouts, TLS/connection failures, and unparseable URLs
are dead and exit 1. `403`/`429` with `x-ratelimit-remaining: 0` are GitHub-rate-limit
skips; other 4xx/5xx responses are skips because they do not prove a page is gone.
Findings are `file:line: URL — reason`, skips are prefixed `skip`, output is sorted, and
a clean run exits 0 with unique-URL, reference, and file counts. No authorization header
is sent. The offline classification tests live in `scripts/check-external-links.test.mjs`
under `test:e2e-env`; the network checker is not in `npm test`, `npm run lint`,
`npm run check:docs`, or either CI workflow.

**Cost.** One CLI, one test file, and a shared `.mjs` core extracted from `doc-links.ts`.
Results depend on the network and are advisory: a 200 soft-404 passes, redirects are
followed, and bare URLs or autolinks are not extracted because D99's parser only sees
Markdown destinations. At the time of writing the corpus has no extracted external
destinations, so the command is a no-op until a doc adds one. A GitHub token is
intentionally unsupported because the checker must not send credentials to arbitrary
hosts.

## D125. Screenshot assets share one MIME table and one identity rule

**Context.** D113 rejects local images and non-Markdown links that Help cannot serve, but
the first pass only required the target to sit under `docs/screenshots/` and for
`resolveDocImage` to return an asset URL. That accepted a directory, an unsupported
extension, and a path whose `screenshots/` segment made Help serve a different same-named
file. The server already had the authoritative MIME table privately.

**Decision.** `src/server/src/docs/assets.ts` exports the frozen `SCREENSHOT_TYPES` table;
`DocsService.asset` and the docs gate import it so the gate cannot accept a type the route
rejects. A served image or local non-Markdown link passes only when it resolves to a
regular file under `docs/screenshots/`, its extension is in `SCREENSHOT_TYPES`, and
`resolveDocImage`/`resolveDocHref` produce exactly the `/api/docs/assets/...` URL for that
repo-relative path. Raw `<img>` and image reference definitions are tagged as images by
`src/web/src/doc-links-core.mjs`, so the image rule covers them; every other existing local
non-Markdown target fails. Missing/escaping/empty targets and non-Markdown fragments remain
`checkDocLinks`' findings, and runtime behavior is unchanged.

**Cost.** One pure module, one metadata tag in the shared extractor, the stricter checker,
and fixture cases in the existing docs-gate test file. No new dependency, network access,
or Help UI change.

## D126. The top-level shell owns the single deploy rollback

**Context.** `deploy/upgrade-vps.sh` and `deploy/cutover-vps.sh` run with
`set -Eeuo pipefail` so a failing step inside a shell function still reaches the `ERR`
trap and rolls back. `-E` also inherits the trap into subshells, and both scripts run
`npm ci`, `npm run build`, and the `migrate-paths` helpers in a redirected
`( … ) >>"$RUN_DIR/…log" 2>&1` subshell. A failing build therefore entered
`on_error` → `rollback()` once inside the subshell (`BASH_SUBSHELL=1`, with fork-local
copies of `MERGED`, `PAUSED`, `STOPPED`, `MOVED`, and `ROLLED_BACK`) and again at top
level: upgrade repeated the `git reset --hard`, the `node_modules`/`dist` restore, and
the master PATCH, and cutover repeated stop/disable, the unit backup restore,
`daemon-reload`, start, the health wait, and the prune. `retention_after`'s existing
`PRUNED`/`BASH_SUBSHELL` guard kept only the upgrade prune single-shot, and a subshell
`log` line was written twice because `log()` appends to the run log and prints to the
same redirected file.

**Decision.** The top-level shell owns the rollback. In both scripts `on_error()` exits
immediately with the failing status when `BASH_SUBSHELL > 0`, before `set +e` and before
logging, so the parent trap logs the same `failed at line N (exit R)` once and calls
`rollback()` once. `cutover-vps.sh` also gains the same `ROLLED_BACK` one-shot guard as
`upgrade-vps.sh` (initialized with the other defaults and reset in `run_cutover`), so a
second `on_signal` cannot re-enter a rollback. `-E` stays: dropping it would stop the trap
firing inside functions such as `upgrade_clone`/`verify_live` and lose rollback entirely.
The `log()` duplication is left alone because no current caller logs from a redirected
subshell; a generic sink check would be speculative.

**Cost.** Three small guards across the two scripts, two comments, and tighter assertions
in the existing build-failure tests of `src/server/test/upgrade.test.ts` and
`src/server/test/cutover.test.ts`. No change to the success path, to failures outside a
subshell, to retention, or to the rollback sequence.

## D127. A failed worktree checkout is logged, not silent

**Context.** `ensureWorktree` returned the scratch workdir with `isolated: false` on every
git problem and logged nothing, so an environment change that broke `git worktree add`
silently ran requests outside their own checkout. The systemd sandbox probe had to assert
the checkout directly because a green turn proved nothing.

**Decision.** `ensureWorktree` takes an optional `ErrorSink` and records one
`engine.worktree` error when a non-null target repo is missing, is not a git work tree, or
fails a git command. Context carries `request`, `targetRepo`, and `stage`
(`target-missing`, `not-a-repo`, `inspect`, `worktree-add`); git errors keep their message.
The scratch fallback, turn behavior, and `WorktreeResult` are unchanged, a request with no
target repo is silent, and `Engine.ensureProc` supplies the engine's sink. Each failed
attempt logs; a persistent breakage reports on every turn and rotation bounds the file.
No UI signal or dedupe is added here.

**Cost.** One optional input field, one logging helper, and one engine call site, plus
tests and docs. Repeated failures repeat the record; `removeWorktree`'s deliberate
best-effort silence and retention reports are untouched.

## D128. A changed valid process file is re-read without a restart

**Context.** D115 left `ProcessStore` caching the first successful `process.json` load
forever, so only an unusable file was re-read. A valid file edited on disk stayed ignored
until a restart even though the file is the authoritative global template. That made a
manual edit surprising and left the "no restart" promise true only for broken files.

**Decision.** `ProcessStore` keeps the exact bytes that produced the cached config and
compares them with the current file on every `get()`. Unchanged bytes return the cache
without re-parsing; changed bytes clear the cache and run the existing `load()` on the
same already-read string. A missing or unreadable file clears the cache and takes the
existing fallback/report path. A successful load caches the config with the bytes that
produced it. A failure still returns the derived fallback, sets `preserveSource`, and
reports through D115. `patch()` serializes once, writes that string, and records it as the
cached bytes so the store's own write is not mistaken for an external edit. External
reloads are reads and do not emit `onChange`; only `patch()` notifies.

**Cost.** One small read per `get()` and no re-parse while the bytes are unchanged.
Detection is byte-based, so a same-size rewrite with unchanged timestamps is still seen;
the tradeoff is a file read per call instead of a `statSync`. An external edit that makes
the file invalid falls back to the derived policy instead of serving the last-known-good
config, matching the existing unusable-file contract, and only cells without their own
`cells.process_json` snapshot are affected.

## D129. Preserved-copy creation shares the same helper as the listing

**Context.** D117 moved preserved-copy listing into `util/preserved-copies.ts` but left the
producer half duplicated in `SettingsStore.preserveUnusableSource()` and
`ProcessStore.preserveUnusableSource()`: both built the same UTC stamp, probed the same
`-N` suffix with `existsSync`, and then wrote through `writePrivateFile`. Two writers were
free to drift from the ordering rule the reader owns, and the probe-then-rename sequence
could overwrite a copy that another process created after the probe, contradicting the
"never overwrites an earlier copy" promise.

**Decision.** `createPreservedCopy(file, contents, options?)` lives in
`util/preserved-copies.ts` and owns the stamp, the suffix loop, the exclusive create, and
the owner-only mode. It writes `<file>.invalid-<UTC>` and then `-1`, `-2`, ... with
`writeFileSync(..., { flag: 'wx', mode: 0o600 })`, retrying on `EEXIST`, and chmods the
result to `0600` so the umask cannot widen it. A non-`EEXIST` failure removes any partial
candidate and rethrows, so a failed preserve aborts the save and reports
`settings.backupFailed` or `process.backupFailed` instead of leaving a truncated copy.
The helper takes an injectable `now` so tests are deterministic without fake timers. Both
stores keep their own error routing, console message, `preservedFilePath`, and the process
five-copy prune; the live-file write still uses `writePrivateFile`.

**Cost.** One shared module owns the whole name/creation rule; a change to the stamp or
suffix now updates the producer and the reader together. The suffix loop stays unbounded,
matching the previous probe, and the helper adds one `chmod` per preserved copy. No API,
UI, database, or file-format change.

## D130. The Cell master drawer's Scorecard card offers the same Custom window

**Context.** D107 gave the Cell master drawer the Scorecards page's preset control so
operators could widen the latest-five card without leaving the drawer, but it left the
drawer preset-only and D108 deliberately deferred a drawer-level custom range. Meanwhile
the Scorecards page grew a Custom segment with browser-local dates, optional minute-level
times, inclusive bounds, prefill from the current preset, and an Apply step. Copying that
state machine and its four inputs into the drawer would give the same window two
implementations and let them drift on parsing, prefill, or validation.

**Decision.** Add **Custom** to the drawer through the page's existing model rather than a
copy. `ScorecardPeriod.tsx` now exports `CustomRangeSeed`/`customRangeSeed` for the prefill,
`appliedRangeLabel` for the applied local window, and `ScorecardCustomRange` for the four
inputs, **Apply**, and the inline applied/validation line; `ScorecardsPage` and
`MasterDetail` both use them. Selecting Custom prefills from the current finite preset (or
72 hours from **All**), applies at once, and requires **Apply** for edits. The drawer sends
`since` and `until` with its existing `limit=5` and still does not page or send a probe row;
switching to a preset restores that preset's rolling `since` and omits `until`. The applied
Custom window is fixed, so the drawer's 10-second reload re-reads the same bounds instead of
sliding them, and the request guard keys on the bounds rather than only on
`range === 'custom'` so a queued poll cannot restore an older window. This supersedes the
"drawer is preset-only" sentences in D107 and D108; the page's behavior is unchanged.

**Why not a drawer-local copy.** The page's prefill, parsing, error strings, and applied
label are user-visible contract. One shared component keeps the two surfaces identical and
keeps the date/time logic beside `customWindow`, where D108 placed it. A drawer-only layout
variant was rejected because the same wrapped field row fits the narrower card.

**Cost.** One more consumer of the shared period module and no API, schema, scheduler,
retention, or dependency change. The page's tests run unchanged as the extraction guard. The
drawer can still show at most five reports, by design, and the Custom range is not persisted
across drawer opens (D107).

## D131. The Scorecards period is URL route state

**Context.** D20 keeps the current page, cell, request, master, and Help target in the SPA
query string so a reload or a phone switching apps returns to the same place. D108 and
D118 added preset and Custom scorecard periods, but both kept the selection in
`ScorecardsPage` component state, so a reload or a shared link always fell back to the
default 72 hours. D108 and D118 explicitly left URL persistence as separate work.

**Decision.** The applied Scorecards period is part of the route. A non-default preset is
stored as `period=24h|7d|30d|all`, the default 72h is omitted, and Custom adds local
`startDate`, `startTime`, `endDate`, and `endTime` values alongside `period=custom`.
Only the applied selection is written: selecting a preset or Custom commits immediately,
**Apply** commits an edited Custom draft, and draft edits, Refresh, paging, layout
switches, and cell changes do not rewrite the period. Route writes use the existing
`replaceState` effect, so changing the period creates no back-button entry. `App` parses
the params back into one selection, holds the committed copy, and reseeds the page when
its cell key remounts it. `parseScorecardPeriod` accepts absent or blank Custom times as
`00:00`/`23:59`, validates dates and times through `customWindow`, and falls back to 72h
for an unknown preset or a missing, malformed, impossible, or inverted Custom range; the
normal URL sync then removes the bad keys. `writeScorecardPeriod` clears all five keys
before writing, and `customRangeSeedFromWindow` converts an applied `DateWindow` back to
the four local fields so the shared `ScorecardCustomRange` panel from D130, which
reports only the window, can still persist the exact selection.

**Why local fields.** The existing control is a pair of native local date/time inputs and
the summary reads already use browser-local bounds. Storing the wall-clock fields round
trips those controls exactly, including the inclusive end minute (`:59.999`), and keeps
the URL readable and editable. A link shared across timezones selects the same local
wall-clock range in the recipient's browser, matching the app's local-time contract; it
does not preserve an absolute instant across zones.

**Cost.** No API, schema, scheduler, retention, or report-content change: the three
summary reads already accept inclusive epoch-ms bounds. The URL gains at most five short
parameters, and a tampered or partial period URL silently loads the default 72h range.
Only the Scorecards page is persisted; the Cell master drawer keeps its own unpersisted
period. This supersedes the "URL persistence is separate work" sentences in D108 and D118
without rewriting them.

## D132. The due-cell summary scan reads one grouped latest-per-cell query

**Context.** D119 grouped the all-cells status read but deliberately left
`SummaryScheduler.scan()` calling `summaries.latest(cellId)` inside its per-cell loop. Every
30-second tick and every settings or cell-list refresh therefore issued one indexed point
lookup per cell just to compare the newest report's timestamp with the interval, even
though `latestPerCell()` already returns that newest row for every cell in one query.

**Decision.** After the single `cells.list()` snapshot and live-cell failure pruning,
`scan()` calls `summaries.latestPerCell()` once when the snapshot is non-empty and builds a
`cellId -> createdAt` map. The loop reads that map instead of the per-cell `latest()` call;
a missing entry keeps `dueAt` at `0`, so a cell without a report is still due immediately.
The queued-job and spend-cap gates, `max(dueAt, failure.at + min(intervalMs, 30 min))`
comparison, enqueue call, swallowed rejection, drain serialization, coalescing, and
30-second cadence are unchanged. An empty board skips the summary query, and the loop still
iterates the cell snapshot, so a grouped row for a deleted cell cannot enqueue work.
`statusFor()` keeps its single-cell `latest()` lookup by design. This completes the scan
half deferred by D119.

**Cost.** A scan now performs at most one grouped read instead of N point lookups, though
that read also runs when every cell is queued or paused because the grouped map is fetched
before the per-cell gates. It hydrates full report rows and ranks a second row per cell for
`hasOlder`, which the scan ignores; a timestamp-only projection remains separate follow-up
work. The read is bounded by `retention.cellSummariesDays`. No schema, index, route, response,
or web-client change.

## D133. A stale scorecard session location is reset once

**Context.** OpenCode records each session's absolute working directory in its own store.
APS persists only the adapter session id in `session.json`, and the internal scorecard
session runs in `<dataDir>/requests/__summary__:<cellId>/cwd`. Moving the data directory
(D46, the live cutover) leaves the saved id pointing at the old path, so
`opencode run --session <id>` fails with `Location not found: <old cwd>` before the turn
starts. APS kept the stale id and retried the same failure every interval, and the
Scorecards page and Cell master drawer showed the error as `lastError` indefinitely.

**Decision.** `isStaleSessionLocationFailure` classifies only OpenCode's
`Location not found: <absolute path>` text, including when it arrives inside the engine's
`stderr:` wrapper. `SummaryService.generate` makes at most two attempts: when the first
attempt fails that way and a saved session id existed, it calls
`Engine.clearSavedSession`, which removes only `sessionId` (keeping the harness pin,
usage, and transcript) and drops any child that still holds the old session, then retries
once as a fresh session. The retry's transcript boundary is taken per attempt, so the
failed attempt's warning never enters the report. A recovered retry stores a normal
`cell_summaries` row, sends no failure notification, and clears the scheduler's backoff;
a second failure, a missing saved id, another harness, or any other error follows the
existing notification and backoff path.

**Why not rewrite OpenCode's store or migrate harness state.** APS does not own OpenCode's
database format, and the scorecard narrative is fully regenerable from the deterministic
facts prompt. Retrying locally repairs existing cells without an operator migration or a
startup-wide reset that would discard recall for unrelated sessions.

**Cost.** The retried scorecard loses the summary session's accumulated narrative
continuity for that run, and the orphaned OpenCode session remains in OpenCode's own store.
The repair is scoped to scorecards; a master or request chat with the same stale location
still fails until that surface gets its own reset (tracked separately). No API, schema,
scheduler, retention, dependency, or web change.

## D134. The Scorecards layout and period history live in the URL too

**Context.** D131 put the applied Scorecards period in the route, but deliberately kept
the Grouped/Flat layout in component state and wrote route changes with `replaceState`,
so a reload lost the layout and a period change created no back-button entry. The App
writer also rebuilt the query string, which dropped unrelated parameters. The request
requires the layout and reload/back-forward behavior together with the period.

**Decision.** The Scorecards route now also carries `view=flat`; Grouped is the omitted
default. `parseScorecardView`/`writeScorecardView` sit beside D131's period helpers, and
`App` holds the layout as route state alongside the period. `readRoute()` restores both
when the page is Scorecards. A user-driven period or layout change writes `pushState`, so
Back/Forward moves through those states without a reload; a history move or other route
change uses `replaceState`. The App writer merges its keys into the current query instead
of rebuilding it, so unrelated parameters survive, and it drops the Scorecards keys when
leaving the page. A history move remounts the page from the route, while a period or
layout change the page just reported only updates the route, so it does not clobber the
local draft or double-fetch.

**Cost.** The URL gains one optional short parameter. Two writers still touch one query
string, so both must merge rather than replace the whole search. The page has to
distinguish its own reported period from an external history restore; existing local state
remains authoritative for an unapplied Custom draft. No API, schema, scheduler,
retention, dependency, or drawer-persistence change is involved.

## D135. `repair:permissions` refuses a symlinked `requests/` root

**Context.** D74's bulk repair followed a symlinked `requests/` root because it used
`stat`, and D121 kept that policy while moving the scanner into
`permission-repair.ts` and filing the rule change separately. Following the link let
`--apply` chmod the link target to `0700` and then tighten every direct child of that
target as if each were a session workdir. A `requests/` symlink aimed at a home
directory, a shared mount, or the data dir's parent therefore hardened unrelated files,
and the dry run advertised those unrelated paths as pending changes. A dangling link
failed more quietly: `stat` threw `ENOENT`, so the CLI printed `nothing to repair` and
exited 0.

**Decision.** `repairPermissions` calls `PermissionRepair.root` with
`{ symlinks: 'refuse' }`, so a symlinked `requests/` root (dangling included) records
one `error ...: is a symbolic link` entry, chmods nothing, does not `readdir` the target,
and exits 1 in both dry-run and `--apply`. The option is explicit because it pins the
rule even if the scanner default changes. The scanner's `follow` policy is gone:
`RootOptions.symlinks` is `refuse` (the default) or `skip`, an `lstat`-only check. The
two cutover repairs keep `skip` for their own root and keep refusing a symlinked
`runs/` or `upgrades/` (D120). An operator repairing a relocated tree points `--data-dir`
at the real parent so `requests/` is a real directory again.

**Why not D120's skip-and-scan rule.** There the root is only a container: the hardened
tree is `runs/` or `upgrades/`, and a symlinked `runs/`/`upgrades/` is refused. For
`requests/` every direct child is a session workdir, so skipping the root chmod but
walking the link would still tighten every child of an arbitrary target. Refusal is the
only fail-closed option.

**Cost.** A relocated `requests/` tree needs the `--data-dir <parent>` invocation, and a
dangling link now fails the repair instead of passing as "nothing to repair". No new
flag, exit code, report format, or child rule; the shell `chmod`s in
`deploy/upgrade-vps.sh`/`cutover-vps.sh` are unchanged.

## D136. Deploys warn when the shared cutover root is still permissive

**Context.** D120 made `~/.aps-cutover` owner-only for new installs and taught both repair
commands to tighten an existing root, but the deploy scripts never chmod that root and
said nothing when it was still `0755`. An operator who never ran a repair kept a
world-listable root indefinitely: other local accounts could see run and upgrade names and
resolve the `latest` target, even though the `0700` children protected the contents. A
new-install root was already correct, so only older hosts needed the advisory.

**Decision.** `deploy/cutover-vps.sh` and `deploy/upgrade-vps.sh` each run a local
`warn_if_cutover_root_permissive` helper from `check_preflight()`, after the required
commands and `systemctl --user show-environment` succeed and before any refusal. A missing
root or an exact `700` is silent. Any other directory mode logs one `WARNING:` line with
the path, the observed mode, `expected 700`, and both `npm run repair:runs -- --apply` and
`npm run repair:upgrades -- --apply`; a symlink is reported as a symlink without being
followed or chmodded; a `stat` failure logs that the check was skipped. Every path returns
success. The helper uses `log()`, so a real run records the warning in `cutover.log` or
`upgrade.log`, and it is a deliberate duplicate rather than a shared library to match the
scripts' existing independence. Because it sits in preflight, `--dry-run`, the `--detach`
parent, and the internal `--run` path all report it; a detached deploy can print it once in
the parent and once in the run log.

**Cost.** Two small duplicated helpers, one call site per script, focused tests, and doc
updates. The warning is advisory only: an operator can ignore it and leave the root
permissive, and D120's rule that a deploy never changes an existing root is unchanged.
No repair CLI, retention, run-directory mode, `latest`, argument, or runtime change.

## D137. The upgrade root is created before `latest` on the internal no-op path

**Context.** D120 wrapped `point_upgrade_latest`'s `mkdir -p` in `umask 077`, but
`run_upgrade`'s `OLD_SHA == TARGET` branch still wrote
`~/.aps-cutover/upgrades/latest` before anything created `upgrades/`. An external
`--run --run-dir` under a missing `~/.aps-cutover` therefore made `ln` fail, which the
ERR trap turned into `rollback`, overwriting the no-op's `success` state with `failed`.

**Decision.** One `ensure_upgrade_root` helper creates a missing `upgrades/` root under a
local `umask 077`; both `point_upgrade_latest` and the up-to-date branch call it before
the `latest` symlink. An existing root is still never chmodded (D73/D86/D120), and a
genuine creation or link failure still fails closed through the ERR trap rather than being
downgraded to a warning. `retention_after` and its `--no-prune` behavior are unchanged.

**Cost.** Two call sites share one helper; a missing root plus an external run dir now
finishes as `success` with `latest` pointed at the run directory. `repair:upgrades` still
owns tightening an old root.

## D138. The scope grant can hand off the device flow to a file

**Context.** `gh auth refresh` blocks on a browser approval for up to the device code's
~15-minute lifetime. Agent turns run without a TTY, so `grant:github-scope` refused to
start the flow and the workflow-scope grant could not be completed by an agent (the
parent evidence request was dropped for that reason).

**Decision.** An explicit `--device-code-file <path>` starts `gh auth refresh` as a
detached child with stdout/stderr written to `<path>.log`, waits only for the printed
one-time code and verification URL, writes them plus the host, missing scopes, child pid,
log path, and start time to `<path>` as JSON, and exits 3. The child keeps polling after
the helper exits, so the account owner can approve the code from any device; the caller
verifies with `check:github-scope` (exit 0 only) and deletes the handoff and log. The
handoff and log are written atomically with mode 0600 because they are generated state
holding a live one-time code, and a pre-existing 0644 file is repaired. A handoff whose
recorded pid is still alive, whose start time is within the helper's 14-minute TTL, whose
host matches the requested host, and whose recorded scopes cover every missing scope is
reused instead of starting a second device flow. A live handoff for another host or an
incomplete scope set is refused with exit 2 and left in place because its code may still
be usable. An older handoff is replaced even if the pid is still alive: GitHub device
codes expire after about 15 minutes, and the pid may have been recycled by an unrelated
process. The default non-TTY behavior is unchanged (exit 1 and the manual command), and
exit 0 is still reserved for a credential that already passes.

**Cost.** The parser depends on gh's human-readable output; a wording change fails
closed with exit 2 and the redacted log tail. A pending flow dies if the brain service
stops (its cgroup is killed), so the caller reruns the helper. Exit 3 is new and must be
documented anywhere the 0/1/2 contract was quoted.

## D139. First-turn prompts split at a provider cache boundary

**Context.** Each request session starts with a role brief assembled in
`clarify/prompts.ts`; later turns send only the new user text. Provider prompt caching
keys on an identical prefix, but the dispatch brief put the per-request branch on line 2,
so the text shared with every other dispatch session ended almost immediately. When the
briefs are assembled independently, no two sessions have an explicit stable region to
reuse.

**Decision.** `buildFirstPrompt(kind, input)` returns `{stable, volatile}` and
`joinPrompt` always emits the stable side first. Stable holds the role and process
instructions for that scope; volatile holds the ticket title/body/context/acceptance
criteria/target repo, the dispatch branch, master or summary cell context, and intake
instructions. The stable side never contains a request id, title, body, branch, target
repo, cell id, timestamp, or other incidental value. Resume turns stay unchanged, so
they still send only the new user message. Every first-turn call site in `Engine` uses
the builder.

The harnesses keep provider control. Claude Code performs its own prompt caching and the
`claude -p` CLI exposes no app-level `cache_control` surface, so the Claude adapter adds
no flag. OpenCode places prompt-cache breakpoints itself (including Anthropic
`cache_control` and provider-native prefix caching), so `OpencodeHarness.prepare` adds no
cache key to the generated config. The stable region still only hits when it clears the
provider's minimum cacheable size and the next request arrives within the cache TTL; a
per-request worktree can also change the harness-owned system prompt before app content.

**Measurement.** On the implementation host no `claude` binary was installed, and
OpenCode v2.3.2 returned a `provider.auth` 403 (“Model access is disabled”) for its
default model, so this host could not produce a real second-session cache read. A
credentialed host can repeat the check by running two request sessions in the same cell
and harness within five minutes, then reading `usage_events.cache_read_tokens` for the
second turn (for example
`SELECT cache_read_tokens FROM usage_events WHERE session_id = '<second request id>' ORDER BY created_at DESC LIMIT 1;`).
Anthropic's default cache is ephemeral with a five-minute TTL and a minimum prefix of
roughly 1,024 tokens for most current models (2,048 for some small models).

**Cost.** One builder and focused unit tests instead of duplicated string assembly. The
stable prefix is still a prefix, not a whole-request guarantee, and providers that cache
automatically may report zero cache tokens even when the prefix is reusable. The app
still writes no guessed cache values: usage reflects only what the harness reports.

## D140. The Usage page derives a read-only cache hit rate

**Context.** Both harnesses already report prompt-cache read and write tokens, and the
server stores and aggregates them, but the Usage page dropped them. Operators could not
see cache reuse or judge whether a prompt or pricing change was helping.

**Decision.** Add cache read and cache write cards to the Usage summary and a compact
`Cache R/W` plus `Hit rate` column to the model, cell, request, and cell/segment tables.
The rate is computed in the SPA as
`cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`; it is display-only
and never changes cost, estimates, or rollups. A reported zero token count renders `0`.
The rate renders `—` when the denominator is zero or when no cache activity was recorded,
because ingestion currently collapses an absent provider cache field to zero. A
write-only group (read zero, write greater than zero) is real cache activity and shows
`0%`. True presence tracking is a separate follow-up, as is showing the same fields in
the request drawer.

**Cost.** The page adds three summary cards and two narrow table columns; both tables
already scroll horizontally. The API and schema are unchanged.

**Superseded (unknown gate).** D141 records whether the provider supplied each cache
field. After D141, `—` means no turn in the group reported cache reads; a reported zero
is a real `0%` even when both cache totals are zero.

## D141. Cache-token presence is recorded per turn

**Context.** Both parsers normalized a missing provider cache field to `0` with
`tokenCount(...)`, and SQL `COALESCE(SUM(...), 0)` kept it at zero. The Usage page could
not distinguish an omitted field from a provider-reported miss, so its `—` rule could
only guess from zero activity. That guess is wrong for a harness that genuinely reports a
zero cache hit and for a provider that reports writes but omits reads.

**Decision.** `TurnUsage` and `usage_events` carry `cacheReadReported` /
`cacheWriteReported` (raw columns `cache_read_reported` / `cache_write_reported`). A field
is reported only when the provider supplied a finite non-negative number; an explicit
zero counts, while missing, malformed, or negative values do not. Claude checks the two
usage fields it writes, and OpenCode ORs each step's `tokens.cache.read/write` presence so
a multi-step turn keeps a reported field. The engine passes the current sample's presence
through the cumulative Claude delta instead of deriving it from a non-zero delta.
`usage_daily` stores `cache_read_reported_turns` / `cache_write_reported_turns`, and
`UsageTotals` exposes them on totals, groups, series, and cell/segment rows. The Usage
hit rate is `cacheRead / (input + cacheRead + cacheWrite)` and renders only when
`cacheReadReportedTurns > 0`; a zero denominator stays `—`.

Pre-migration raw rows default to reported (`1`) and daily rows are backfilled with
`turns`, because the old evidence cannot be recovered. Historical zero-cache groups
therefore keep the old `0%` behavior instead of becoming unknown; new rows can show `—`.

**Cost.** Two nullable-free integer flags per raw row and two count columns per daily
row, one idempotent migration, and a small amount of parser/engine plumbing. Token totals,
cost estimates, pricing, rollup boundaries, and retention are unchanged. Showing `—` for
an individual unreported cache read/write value remains a UI follow-up.

## D142. An individual cache value renders only when a turn reported it

**Context.** D141 recorded per-turn cache-read/write presence and gated the Usage hit
rate on it, but the cache read and cache write values were still formatted from the
numeric sums. A group with no read report therefore rendered `0` as if the provider had
reported a miss, and a write-only group invented a `0` read beside a real write.

**Decision.** `formatCacheTokens` takes the row's reported-turn count for that field.
`reportedTurns > 0` renders the summed value, including a reported `0`;
`reportedTurns === 0` renders `—` even when the stored sum is non-zero. The two fields are
independent, so `Cache R/W` can show `— / 5`, `0 / —`, `0 / 0`, or `10 / 5`. A missing
count keeps the legacy numeric fallback, matching D141's policy that pre-migration data
counts as reported; a non-finite count is malformed and renders `—`. `formatCachePair`
reads both counts, so the Usage cards, both Usage tables, and the request drawer follow
the same rule. The D141 hit-rate formula and its `cacheReadReportedTurns > 0` gate are
unchanged; write presence does not gate the rate.

**Cost.** Two optional formatter parameters and a pair that reads two existing fields; no
API, schema, cost, pricing, chart, or layout change.

## D143. Usage is scoped to the focused cell and one process segment

**Context.** The Usage page carried its own cell dropdown while the sidebar owned the
SPA's focused cell, and the page's only timeline plotted cost. Operators could not see the
same focus on Usage, could not isolate one process segment's spend or cycle time, and had
no token-over-time view even though every series row already carried all six token sums.

**Decision.** Usage follows the same focused cell as Board and Scorecards and shares the
page selector with it through `?cell=`. Inside a focused cell, a second select scopes the
whole page to one of the six segments or to `unattributed` (master/setup spend outside the
pipeline). The selector lists every segment regardless of enabled state, uses the focused
cell's own labels (or the global template's labels when the cell inherits it) with
canonical fallback, and is URL-persisted as `?segment=`; changing the cell clears it. The
API gains one optional `segment` filter on `GET /api/usage` rather than a new
grouped-series shape: the repository filters raw/daily rows, and the segment
wall/active-time ledger is filtered by the same value. `unattributed` maps to the
normalized empty segment and has no cycle time. Monthly budgets remain cell/overall and
the page says so when a segment filter is active.

A separate **Tokens over time** chart below **Cost over time** reuses the same buckets and
stacks input, output, cache read, cache write, and reasoning. Cache slices plot recorded
values; the tooltip uses the existing reported-turn evidence to mark an unreported field
as `—`, never a reported zero. Tables stay read-only; click-through scoping is a
follow-up.

**Cost.** One optional query parameter, one nullable per-cell UI state plus its URL
parameter, and a hand-built chart using existing series fields. No schema, migration,
rollup, estimate, pricing, or response-shape change. The unfiltered aggregate view and
all existing tables and cache rules are unchanged.

**Superseded (click-through).** D148 makes the **By cell** and **By cell and process
segment** rows scope controls. The tables are no longer read-only.

## D144. Terminal panel restores its browser state and evicts exited sessions at the cap

**Context.** The desktop terminal is server-owned: a websocket detach never kills the PTY,
and `GET /api/terminals` keeps listing a shell until an explicit close or brain exit. A
browser refresh therefore preserved the shell but lost the panel's local state, so the
panel disappeared and reopening selected the newest tab instead of the one in use. A second
confirmed defect: `exit` leaves a session listed as `alive: false` by design, but the
four-session cap counted those dead entries, so four exited shells blocked every new
terminal until the operator closed them by hand. Shutdown also relied on the pty master
closing to reap children even though `TerminalService.closeAll()` existed.

**Decision.** Persist only the panel `open` flag and the selected session id, under
`aps-terminal-layout:v1` in `localStorage`; maximize stays session-only, matching the chat
layout's fullscreen rule. The panel validates the stored id after `GET /api/terminals` and
restores it only when it still exists; otherwise it picks the newest live session, then
the newest exited one, then falls back to the existing auto-create-on-empty behavior. A
create at the four-session cap evicts exited sessions oldest-first (emitting `closed` to
any listener) and still refuses when all four shells are alive. `buildServer` registers an
`onClose` hook that calls `closeAll()` so shutdown and test teardown reap the PTYs. If the
panel unmounts while the initial auto-create is in flight, it deletes the just-created
session instead of leaving an unreachable shell. A failed `/api/terminal` poll keeps the
last known availability rather than hiding an open panel.

**Cost.** A per-browser preference is shared by multiple tabs, so tabs do not have
independent restore targets; the simultaneous empty-list create race between two tabs
remains. D145 later moves PTY ownership to a detached daemon, so the brain-restart
limitation and the `closeAll()` shutdown detail here are superseded while the panel
restore and eviction rules remain. Scrollback transport (mid-escape replay, per-chunk
string copy, backpressure, heartbeat) is unchanged and remains separate work.

## D145. Terminal PTYs live in a detached daemon

**Context.** The browser terminal's `node-pty` sessions lived in the brain process, so a
deploy, crash, or `systemctl --user restart` killed every shell and cleared the list.
The deploy already runs herdr-core outside the brain cgroup for the same reason.

**Decision.** Move PTY ownership into `agent-process-segments-terminal.service`, a
separate systemd user unit that listens on a versioned NDJSON Unix socket
(`$APS_DATA_DIR/terminal.sock`, `0700` directory / `0600` socket). The brain dials the
daemon per operation and proxies the existing WebSocket frames; the daemon owns the four
sessions, the 200 KB buffer, dead-session eviction, and attach counts. The brain never
spawns the daemon because `KillMode=mixed` would kill a child with the brain cgroup.
`GET /api/terminal` gains `persistent` and an optional `unavailableReason` (`'disabled'`
for `APS_TERMINAL=0`, `'daemon-unavailable'` when an enabled brain cannot reach the
daemon); terminal requests return `503` rather than silently falling back.
`APS_TERMINAL_DAEMON=0` is an explicit in-process escape hatch for local work and tests.
tmux was rejected because it adds a runtime dependency and its line-oriented scrollback
would lose the current raw byte buffer and lifecycle metadata.

**Cost.** A second unit to install and keep in sync with the brain's `PATH`, `HOME`, and
`APS_DATA_DIR`; a source or protocol change requires restarting the daemon, which closes
live shells; and daemon crashes or host reboots still lose the shells. Sessions survive
brain restarts only, which is the scope of D29's direct-terminal design.

`deploy/upgrade-vps.sh` and `deploy/cutover-vps.sh` reconcile the tracked terminal unit on
an existing host: they install a missing or changed file, reload systemd, and enable an
inactive daemon, but never restart an active one. A changed unit or protocol therefore
takes effect only on the next deliberate daemon restart. The cutover does this only for
the default layout and treats a terminal-only failure as a warning, not a failed
migration.

## D146. Terminal transport bounds memory and replays only from ANSI ground state

**Context.** A PTY can emit output faster than a browser tab can render or the network can
drain. `SessionStore` used to rebuild one 200 KB string per chunk and trim it with
`slice(-200_000)`, which retained the discarded rope history and could start a replay
inside a CSI/OSC/DCS sequence or between a surrogate pair. `/ws/terminal` sent one frame
per chunk without checking `socket.bufferedAmount`, and a half-open socket had no liveness
check or client recovery path. This applies to both the detached daemon (D145) and the
in-process backend because they share `SessionStore`.

**Decision.** Scrollback lives in a chunk list and is joined only on attach. On overflow
the store drops leading chunks until the retained text starts in ANSI ground state; a
single control sequence larger than the cap is not replayed until it terminates. Each
socket has an 8 MiB outbound backlog cap. When the next frame would exceed it, the server
stops sending, detaches that attachment, closes with `1013`, and terminates after a
five-second grace. A 30 s ping/pong heartbeat terminates sockets that miss a pong. The SPA
retries abnormal closes with 1 s → 30 s backoff, repeating while the panel is open and
the session is alive, and resets the attempt count only on a `ready` frame (not `onopen`,
so an accept-then-drop server still backs off). It keeps one xterm and its scrollback
across retries, probes `GET /api/terminals` before each attempt (a failed probe during a
brain restart only schedules the next delay), and resets the terminal before writing the
daemon's full replay buffer. A `1000`/`1008`/`1011` close, an `exit`/`closed` frame, a
deleted or exited session, unmount, or a session switch does not retry.

**Cost.** Two pure modules (`terminal/scrollback.ts`, `http/websocket.ts`), one store
change, one route wiring change, one client lifecycle change, no new dependency, no
frame/API change, and no new error-log site. Backpressure is expected flow control, not an internal
failure.

## D147. Auto-opening the terminal ensures one session atomically

**Context.** D144 restored the panel and kept auto-create-on-empty, but the panel still
read `GET /api/terminals` and then posted a create when the list was empty. Two SPA tabs
opening together both saw an empty list and both spawned a PTY, so one action left two
shells and each tab attached to a different one. A browser-side create lock would have to
expire a stale owner and would only cover same-origin tabs, while the session store is the
one owner of the list. D145 moved that store behind the daemon protocol, so the dedupe has
to be a store operation, not a brain-side list-then-create.

**Decision.** Add `SessionStore.ensure()`, exposed as `POST /api/terminals/ensure` and an
`ensure` daemon protocol op. It returns the newest live session (or the newest exited one
when none are live) and creates only when the store is empty. The daemon runs the check and
`create()` in one synchronous store call, so concurrent auto-opens share one shell even
though the brain talks to it over an async socket. The response is
`{session, created, sessions}`, where `created` distinguishes the tab that owns cleanup
from a tab that merely adopted the shell, and `sessions` is the same list
`GET /api/terminals` returns. `POST /api/terminals` stays the explicit `+` action and always
spawns a shell.

Because a created shell can now be shared, the unmount cleanup is conditional:
`DELETE /api/terminals/:id?onlyIfUnattached=1` and the matching `closeIfUnattached`
protocol op close an unattached session, return 409 when a listener is attached, and 404
when it is gone. The panel only calls it for a `created: true` response that arrives after
it unmounted, and swallows 409/404.

**Cost.** One route, one protocol op, one result type, and a second delete mode implemented
by both the in-process backend and the daemon client. An adopting tab still does not learn
about sessions created or closed later in another open tab, and two tabs attached to one
PTY still race on resize; those are separate work. A very narrow window remains where the
creator's conditional delete wins before another tab's first attach, so that tab sees
`terminal session not found`; D152 covers that case with one re-ensure.

## D148. Usage breakdown rows apply the cell and segment scope

**Context.** D143 scoped the Usage page with two selects but left every breakdown row
read-only. Finding the cell or segment behind a spend row therefore meant reading the
label and then re-selecting it in the controls above, which made table-driven exploration
slower than the data warranted.

**Decision.** The **By cell** and **By cell and process segment** rows are scope controls,
not new filters. A **By cell** row focuses that cell through the existing `?cell=` state
and lets the parent’s `selectCell` clear the segment, so clicking the focused cell with a
segment active widens back to all segments. A cell/segment row focuses both values;
`segment === null` maps to the explicit `unattributed` value rather than “all segments”.
Clicking the already-active scope is a no-op. Rows whose cell id is empty (“Unassigned”)
or missing from the shared cell list are inert, so stale rows cannot focus a deleted cell.
The row itself is clickable for pointer users, and the label is a real button with the
accessible name `Scope usage to <cell>` or `Scope usage to <cell> · <segment>` for
keyboard and screen-reader users. **By model** and **Top requests** stay read-only; a
model filter or opening a request from Usage would be a different contract and is not
part of this change.

**Cost.** No API, SQL, schema, rollup, response, or dependency change. The page still
writes the same `?cell=` / `?segment=` URL and refetches through the existing filters, so
the accepted scope, the tables, and the charts keep the D143 behavior; the only addition
is the row affordance and its inert-row guard.

## D149. Usage labels inherited cells from the global process template

**Context.** D143 made the Usage segment selector and scope line use the focused cell's
labels with a canonical fallback. A cell whose `process` is null inherits the global
`process.json` template at runtime, but the Usage page never fetched it, so an operator who
set custom global segment labels still saw canonical names for inherited cells in Usage.

**Decision.** When the focused cell has `process === null`, `UsagePage` lazily calls the
existing `GET /api/process` and keeps only its `version` and `segments`. Label lookup is
cell policy first, the fetched global template second, and `SEGMENT_LABELS` last. The same
resolver drives the six selector options and the scope line. The page does not fetch the
global process for the All-cells view or for a cell with its own policy. A failed process
request is deliberately non-fatal: the page keeps the last known global labels, or the
canonical fallback, and usage data, charts, tables, budgets, and the segment query are
unchanged. `unattributed` keeps its fixed label. The cross-cell **By cell and process
segment** table stays canonical because it compares segments across cells, not within one
cell's policy.

**Cost.** One page-local metadata fetch and a three-level label resolver; no server, API,
schema, migration, rollup, pricing, chart, or dependency change.

**Superseded in part (D155).** The cross-cell **By cell and process segment** table now
resolves each row's own cell policy, or the inherited global template, with canonical
fallback. D149's selector and scope-line behavior stands.

## D150. Both workspaces run Vitest 5

**Context.** The web workspace moved to Vite 8 and Vitest 5 while the server stayed on
Vitest 2, leaving two Vitest majors and a Vite 5 tree in the install. Running the server
suite under Vitest 5 exposed a harness change: six tests that drive bash, git, npm, and
systemctl through synchronous `spawnSync`/`execFileSync` block the event loop for 5 to
16 seconds. Vitest 2's timeout timer could not fire while the loop was blocked; Vitest 5
enforces the default 5-second `testTimeout` on wall-clock time, so those tests fail with
`TestTimeoutError`.

**Decision.** Pin the server to `vitest ^5.1.1` like the web workspace and regenerate
the lockfile, removing the Vitest 2 and Vite 5 trees. Keep the 5-second default hang
detector for the rest of the suite and give only the blocking integration tests explicit
timeouts: 30 seconds for the five retention cases in `src/server/test/upgrade.test.ts`
and 60 seconds for the mode matrix in `src/server/test/dev-preflight.test.ts`. A global
`testTimeout` override was rejected because it would hide genuine hangs in the other
1200-plus cases.

**Cost.** Those six tests now carry explicit timeouts, and a real hang there takes 30 to
60 seconds to fail. npm may keep a separate Vitest copy per workspace instead of hoisting
one; that is accepted rather than hand-editing the lockfile. D156 converts the
script-running integration tests to async child processes so Vitest can cancel them.

## D151. The brain authenticates one operator and enforces an exact Host allowlist

**Status:** superseded by D160. The operator token, sessions, login, and API/WebSocket
auth guard are removed; the exact Host allowlist remains.

**Context.** The same-origin guard rejects a foreign browser `Origin`, but it cannot stop
DNS rebinding: a rebound page presents a matching `Origin` and `Host`, so the two agree.
The desktop terminal is a direct shell, so an unauthenticated visitor who reaches the port
through a tunnel mistake gets full control. The docs said "no in-process auth by design";
the tunnel was the only gate.

**Decision.** Design a single-operator security model in `docs/15-security-model.md`: one
bearer token from `APS_AUTH_TOKEN` or `<dataDir>/auth-token` (mode `0600`), an opaque
`aps_session` cookie (`HttpOnly`, `SameSite=Strict`, `Secure` on https) backed by an
`auth_sessions` table, login/logout/status endpoints, and a default-deny auth guard for
`/api/*` and `/ws*`. Browsers use the host-only cookie; non-browser HTTP clients may send
`Authorization: Bearer <token>`, while WebSockets use the cookie only. The SPA login
screen, logout action, and 401-to-login flow are built on that contract. Add an exact,
additive `APS_ALLOWED_HOSTS` allowlist with the Host check before the origin check and
before routing. Keep the tunnel/SSO as the audience gate; add no multi-user accounts or
in-process SSO. Status: the server auth core, SPA login, MCP/script credentials, and exact
Host allowlist are built.

**Cost.** A login step and a 30-day session; a token file to create and rotate; a session
table and migration; login/logout UI and client credential plumbing; test churn; and a
new required Host entry for a Tailscale-only deployment. A leaked token or an XSS on the
brain origin is full operator control. `APS_AUTH=off` remains a loopback-only escape
hatch.

## D152. A missing terminal session re-ensures once

**Context.** D147's atomic ensure lets tabs adopt a shared auto-created shell, but the
creator can unmount and conditionally delete it before an adopting tab's first attach. The
adopting tab then gets `{t:'error', message:'terminal session not found'}` and a `1008`
close. Before this change the panel treated that as fatal, leaving an open panel pointed
at an id the daemon no longer has even though another `ensure` would return or create a
usable session. The same signal also appears when a restored id has disappeared.

**Decision.** The panel allows one automatic recovery per panel mount. The first
`terminal session not found` frame consumes the attempt, suppresses the fatal 1008 paint,
and calls `POST /api/terminals/ensure` once; it then attaches to the returned session when
the id differs, or clears the stale id, clears the stored layout, and surfaces one error
when the call fails or returns the same id. A second not-found, including one for the
replacement, is fatal and never starts another ensure. It is per-mount rather than per-id
so a daemon or server defect that keeps returning short-lived ids cannot loop. Recovery
never uses `POST /api/terminals`; the explicit create route remains the `+` action. If the
panel unmounts or the user chooses another tab while the re-ensure is in flight, the
result is discarded and a `created: true` response is deleted with
`onlyIfUnattached=1`, mirroring the mount-time cleanup.

**Cost.** A client recovery path with four refs in `TerminalPanel.tsx`, one extra ensure
request on the rare race, and no server, protocol, schema, or dependency change. The old
shell's scrollback is not preserved because the replacement is a different PTY. This
recovery is independent of the cross-tab session sync and resize ownership added around
the same terminal transport.

## D153. Open terminal panels sync from a storage ping and a visible poll

**Context.** D147 made the auto-open path atomic, but a tab whose socket stayed connected
did not learn about a session another tab created, closed, exited, or evicted. A
same-origin `storage` ping now makes create/close/ensure changes feel immediate, but it
cannot announce a natural exit, an eviction triggered by another client, or a change from
another browser. `GET /api/terminal` only carries counts, so the strip needs the full
`GET /api/terminals` list.

**Decision.** Keep the `aps-terminal-sessions:v1` storage ping as the fast same-origin
signal. While the panel is mounted and visible, also reconcile `GET /api/terminals` every
5 s and immediately on visible/focus. The list stays authoritative: the active id is kept
when it still exists, otherwise `pickTerminalSession` falls back and an empty result clears
the stored id. The poll is read-only, skips while hidden, keeps one background request in
flight, stays quiet on failure, and only notifies the sidebar when a material field
changes. The existing list sequence invalidates a response superseded by a newer request
or a local create/close.

**Cost.** One read-only GET every five seconds while a panel is visible, plus a small pure
comparison module and one background in-flight ref. No server, daemon, API, WebSocket
frame, dependency, or lockfile change. Same-origin tabs still get the immediate ping;
cross-browser and external-client changes arrive on the next poll. Server-push events
would cut that latency but would expand the daemon/frame contract, so they remain
separate work.

## D154. Top requests rows open the request drawer without changing Usage scope

**Context.** D148 made the cell and cell/segment breakdown rows scope controls and left
**Top requests** read-only. The usage response already identifies each request row by
request id, and the SPA already owns the request drawer as `?request=`. A dead-end spend
row therefore forced operators to leave Usage and find the request on the board.

**Decision.** **Top requests** rows are an open-request control, not a scope control. The
row is clickable and its label is a real button with the accessible name
`Open request <label>`. The page calls a new `onSelectRequest(requestId)` prop; it never
routes through `onSelectCell`/`onSelectSegment`. Opening sets the shell's `detailId`, so
the URL gains `?request=` beside the existing `?page=usage&cell=…&segment=…`. The cell and
segment scope are deliberately preserved: opening a request is navigation to that
request, not a request to refocus the page on its cell. The shell also clears `?master=`
so two drawers cannot stack. Closing the drawer removes only `?request=` and leaves the
Usage scope intact. A row with an empty request id is inert. The response has no
request-existence flag, so a deleted request keeps its historical id and opens the normal
drawer error path instead of being guessed inert in the client. **By model** stays
read-only; a model filter needs a server query contract. This supersedes the
**Top requests** half of D148.

**Cost.** One page prop, one generalized row control, and shell wiring; no API, SQL,
schema, rollup, pricing, or dependency change. The Usage page does not refetch when the
drawer opens because `detailId` is not one of its loader inputs; the drawer's own
request-scoped usage card still fetches by `requestId`.

## D155. Usage table labels each cell with its effective process

**Context.** D149 made the focused cell's selector and scope line honor the cell policy
or inherited global template, but deliberately left the cross-cell **By cell and process
segment** table canonical. A cell that renamed `implement` to `Build` therefore appeared
as `Build` in the selector but `Implement` in the table, and the table has no single
focused process to borrow.

**Decision.** `UsagePage` resolves the segment label per row from that row's own
`cellId`: the cell policy first, the fetched global template second, and `SEGMENT_LABELS`
last. `UsageCellSegmentGroup.label` stays canonical for API consumers. The page fetches
`/api/process` when the focused cell inherits or when any known cell in the shared feed
inherits, because the all-cells table can display inherited cells. Missing cells use the
global label when available and otherwise canonical, and remain inert for click-through.
`Unattributed` keeps its fixed label. A failed process request remains non-fatal and falls
back to canonical labels.

**Cost.** One page-local resolver and a broader condition on the existing metadata fetch.
No server, API, SQL, schema, rollup, response-shape, or dependency change.

## D156. Long integration tests spawn asynchronously and die with their test

**Context.** D150 kept the five-second default and gave the blocking integration tests
explicit 30–60 second budgets. Those tests still drove bash and node through `spawnSync`,
so a hung script blocked the Vitest worker: the timeout could not fire, and the children
outlived the run. The tests assert only `status`, `stdout`, and `stderr`.

**Decision.** Add `src/server/test/run-process.ts`, which wraps async `spawn`, collects
UTF-8 output, and accepts the per-test `AbortSignal` from Vitest 5. The child gets its own
process group on POSIX (`detached`), so aborting the test sends `SIGKILL` across the group
instead of just the direct child. The helper resolves with `status: null, aborted: true`
after an abort because a timed-out test is no longer awaited; rejecting there would risk an
unhandled rejection. It uses no wall-clock timer, so the Vitest budget is the single
timeout. `upgrade.test.ts`, `cutover.test.ts`, `dev-preflight.test.ts`,
`prune-cutover-runs.test.ts`, `migrate-paths.test.ts`, and `tmp.test.ts` use the helper.
Long cases keep their explicit budgets and short cases run under the five-second default.
Short synchronous `git` fixture calls are unchanged.

**Cost.** Test callbacks are async and await every script run, and the abort path must keep
the process-group kill and listener cleanup correct. Every server test that runs a repo
script is now async and cancellable, so no synchronous script calls remain. Short `git`
fixture setup stays synchronous because it is bounded.

## D157. Usage By model rows apply a model scope

**Context.** D148 made the cell and cell/segment breakdown rows scope controls and D154
opened requests from **Top requests**, but both left **By model** read-only because the
usage query had no model filter. The ledger already stores the model on every raw turn
and in the daily rollups, so the missing piece was a query contract and a URL-restored
page scope, not new data.

**Decision.** **By model** rows are scope controls. The row is clickable and its label is a
real button with the accessible name `Scope usage to model <label>`. The page sends
`model=<key>` to `GET /api/usage`, which adds an exact `x.model = @model` predicate beside
the existing cell, segment, and date filters. `''` is a real filter value for the
`Unknown model` bucket; an absent `model` means all models. The shell keeps the scope in
`?model=`, restoring an empty value with `has('model')` rather than truthiness, and the
scope line names the active model with a **Clear model filter** control that preserves the
cell and segment scope. Clicking the already-active model is a no-op. A model is global,
so changing the cell or segment keeps it; leaving Usage clears it. Segment cycle time
comes from `request_segment_visits`/`request_segment_turns`, which have no model column,
so wall and active time stay segment-wide while cost, tokens, and turns follow the model;
the table says so, and the budget card remains overall/per-cell. This supersedes only
D154's **By model** sentence.

**Superseded in part (D162).** Segment cycle time now follows the model too; the sentence
above about wall and active time staying segment-wide no longer holds.

**Cost.** One optional filter field, one SQL predicate, one query-schema field, one shell
route key, and one row control; no database migration, rollup, pricing, or dependency
change. Model-attributed cycle time would need new data capture and remains separate
work.

## D158. Closing the request drawer refreshes the Usage breakdown in place

**Context.** D154 made **Top requests** rows open the request drawer while preserving the
Usage range and cell/segment scope. The page deliberately did not refetch when the drawer
opened, so a request renamed or retitled inside the drawer left a stale label in the
breakdown until a reload or another filter change.

**Decision.** The shell watches the drawer's `detailId` transition from open to closed
while the Usage page remains the active page and bumps a `usageRefreshToken`. `UsagePage`
keeps that token in its existing loader effect's dependencies, so it refetches the same
range, cell, and segment without remounting. The Close button and a browser Back that
removes `?request=` both refresh; opening a request still does not. The current data
stays rendered until the response replaces it, so there is no loading-state reset, and
the local range, filters, and scroll position survive. A failed refresh keeps the last
good data and uses the page's existing error banner. An incidental close such as opening
Cell master may also refresh; one scoped GET is harmless. The drawer's own
request-scoped usage card fetch is unchanged. A `key` remount was rejected because it
would reset the page's range and scroll position, and no server change is needed because
the usage response already joins the request title.

**Cost.** One shell token and effect, one page prop, and one dependent loader effect; no
API, SQL, schema, rollup, pricing, or dependency change.

## D159. Fixture modes are proven under the inherited umask and `077`

**Context.** Fixtures that create directories and files with `mkdirSync` or
`writeFileSync` inherit the caller's umask. A suite that passes under the usual `022`
can therefore fail on a host that runs `0077`, and the repair/permission code asserts
exact directory and file modes. Three commits added the test gate without recording why:
`50af931` re-ran the fixture and permission-repair suites under `0077`; `28559fc`
re-ran the whole server suite under `077` and wired that pass into root `npm test`;
`946479b` guarded the bare `npm test` CI step that carries it.

**Decision.** Fixtures force their own modes and never rely on creation defaults, and
root `npm test` exercises the suite under both the inherited umask and `077`. The
full-suite `test:server-umask` runs `sh -c 'umask 077 && npm test --workspace src/server'`
and has no Windows branch: it needs a POSIX `sh`. The targeted `test:umask` runner
(`scripts/test-repair-umask.mjs`) re-runs the five fixture and permission-repair suites
under `077` and skips on Windows, where `process.umask` and the mode assertions are
unavailable; it remains available as a focused command, but root `npm test` no longer
invokes it. At the time of this decision root `npm test` runs the default server suite,
then `test:server-umask`, then the web suite and `test:e2e-env`, so the hardened pass is
not conditional on CI.

The gate lives in root `npm test` because CI already invokes bare `npm test`; putting it
in a workflow step would require editing `.github/workflows/`, which needs a
`workflow`-scoped credential the rebuild host did not have, and AGENTS invariant 47
forbids deploy-key, SSH, or API workarounds. Removal is guarded from several sides:
`scripts/test-umask-gate.test.mjs` pins the full-suite gate and its unconditional
`umask 077`; `scripts/test-repair-umask.test.mjs` and
`src/server/test/dev-preflight.test.ts` pin the exact root `test` string and the narrow
runner's five files and Windows skip; and `src/server/test/ci-workflow.test.ts` fails if
either workflow stops invoking bare `npm test`.

**Cost.** The server suite runs a second time under `077` (about 90–100 s on the rebuild
host). The targeted runner duplicates files the full-suite pass already covers; it stays
useful as a fast focused command and adds no automatic run now that it is outside root
`npm test`. In exchange, a fixture that silently depends on permissive creation defaults
fails locally and in CI instead of only on a hardened host.

## D160. Authentication belongs to the harnesses, not the orchestration layer

**Context.** D151 added a single-operator bearer token, `auth_sessions`, the `aps_session`
cookie, `/api/auth/*`, an SPA login gate, and a default-deny API/WebSocket guard. The
brain also injected that token into the bundled `aps` MCP child and the proof/operator
scripts. In practice the token duplicated a boundary the process cannot enforce against
its own OS user: anyone who could reach the loopback port as the service user could read
`<dataDir>/auth-token`. The assets that matter are provider credentials and the harness
account, and each harness CLI already owns and validates those. The layer also created a
recurring operational failure: deploy probes, smoke scripts, and upgrades had to carry the
token, and a build that enabled the guard could fail its own post-restart check.

**Decision.** Remove operator authentication from the orchestration layer. The brain has
no token, no `auth_sessions`, no cookie, no `/api/auth/*`, no login screen, no logout
action, and no API/WebSocket auth guard. The SPA renders the operator shell directly. The
bundled `aps` MCP proxy calls the loopback brain without credentials, and the harness no
longer injects `APS_AUTH_TOKEN` into the MCP child or receives one for the agent child.
Keep the exact `Host` allowlist and the same-origin guard: they are network boundaries,
not operator authentication, and they still stop DNS rebinding and ordinary cross-origin
requests. Keep the loopback bind default and the `APS_ALLOW_REMOTE_BIND=1` opt-in. The
tunnel/SSO in front of the port remains the audience gate; each harness remains
responsible for its own provider authentication.

**Cost.** A misconfigured tunnel or SSO now exposes the full brain and terminal to anyone
who reaches the port; the deployment must keep the port loopback-only or behind an
authenticated proxy. There is no per-operator session to revoke and no in-process second
factor. The Host allowlist still needs the public name configured. In exchange, the
orchestration layer has one less credential to create, rotate, leak, and thread through
every client, and a harness credential cannot be bypassed by a brain-level login.

## D161. The server suite caps Vitest workers at four by default

**Context.** Vitest defaults `maxWorkers` to `availableParallelism() - 1`. On a 65-core,
memory-constrained host that spawned ~65 workers and 38 of 65 files failed with
spawn/git/exec errors (838 failed tests) even though the tree was green at
`--maxWorkers=2`. The failure mode is environmental oversubscription, not a bad test.

**Decision.** `src/server/vitest.config.mts` resolves `test.maxWorkers` as
`min(4, availableParallelism())` through the pure `resolveMaxWorkers` helper in
`src/server/vitest-workers.ts`. A 4-core CI runner stays at four workers and a 65-core
host is bounded. `APS_TEST_MAX_WORKERS=<positive integer>` sets an exact count (it may
exceed the core count); `0` or `off` leaves `maxWorkers` unset so Vitest uses its own
default; any other value fails config load with a message naming the variable and the
accepted forms. The cap lives in the config rather than the root `test` script so the
script guards stay untouched and direct `vitest run`, the umask re-runs, and the stress
runners all see it. `src/server/test/vitest-workers.test.ts` covers the resolver, and
`AGENTS.md`/`README.md`/`docs/02-status.md` document the override. The manual stress
runners forward `APS_TEST_MAX_WORKERS` through their pinned child env (validated before
the suite starts), while still scrubbing every other inherited `APS_*` name.

**Cost.** One helper, one guard test, and documentation. No CI workflow, dependency,
pool, isolation, or `package.json` script change.

## D162. Segment cycle time is attributed to the models that ran in the visit

**Context.** D157 scoped the Usage page by model for cost, tokens, turns, and the
cell/segment usage columns, but `request_segment_visits` and `request_segment_turns` had
no model evidence. Wall and active time therefore stayed segment-wide and the table had to
say so. A visit spans a request state and can contain zero, one, or several model turns;
the effective model is only resolved when a turn starts, so a visit-level model would be a
guess.

**Decision.** `request_segment_turns` stores the effective model of each turn (`''` when
none was reported); visits stay model-less. A model-filtered segment query allocates each
visit's clipped wall time across its overlapping turns in proportion to their clipped
active time, and idle time inside the visit follows the same shares. A visit with no turn
belongs to the `''` unknown bucket. Shares are integer milliseconds and add back to the
visit's wall time, so omitted-model queries keep today's totals. Active time is filtered
exactly per turn. Old turn rows are backfilled best-effort from the matching
`usage_events` row when it survived retention and otherwise stay unknown. No new index is
needed: the existing time/cell indexes bound the same scans. The segment ledgers were
unpruned at the time; D165 later bounds them on the usage retention window.

**Cost.** One column, one idempotent migration/backfill, one allocation branch in
`durations()`, and focused tests; no new table, rollup, index, UI control, pricing change,
or dependency.

## D163. The turn ceiling defaults to thirty minutes and a cell can override it

**Context.** D35 bounded one agent turn at ten minutes. That bound was set before the
implement and merge segments ran full gates inside a single turn, and before the live
brain was asked to rebase, run the whole suite, and review in one turn. Turns that were
actively working were killed at ten minutes, which read as a crash rather than a timeout:
the message named only the duration and the request id was nowhere in it. Config parsing
also fell back silently to ten minutes for any malformed value, so a mistyped unit looked
like a hang.

**Decision.** Raise the brain-wide default to `1_800_000` ms (thirty minutes) and add a
nullable `cells.turn_timeout_ms` override, resolved through the same per-cell config seam
that already supplies model, effort, harness, and auto-compaction. One pair of exported
bounds (`MIN_TURN_TIMEOUT_MS` 1,000 and `MAX_TURN_TIMEOUT_MS` 14,400,000) is shared by the
env parser, the HTTP/cell schema, and the MCP draft tool, so there is no second ceiling.
Thirty minutes clears a cold lint + typecheck + server/web suite run plus a rebase and
review sequence, while still bounding a hung child to half an hour; the old value remains
reachable by setting the variable. The minimum stays at one second because the e2e env
builder already floors there and the systemd probe passes small `--timeout` values. Four
hours is the maximum so a stuck turn cannot pin a session for most of a day. An invalid
env value now fails startup naming the variable, the value, and the range, and an invalid
cell value is a 400. A timeout now names the effective value and the request or session.
Env-only configuration and a single global runtime setting were rejected: the former
needs a restart and cannot tune a heavy cell, the latter gives every cell one value and
would make the engine read the settings store at turn start.

**Cost.** One additive column and migration, a cell-editor field, a draft/API field, and
a wider timeout message. Cell policy is still a snapshot; an operator who wants one cell
to run longer edits that cell instead of the brain default.

## D164. The web Vitest suite caps its worker pool

**Context.** Vitest defaults `maxWorkers` to `availableParallelism() - 1`. On a
high-core, memory-constrained host that opens one V8 context per test file and, under
`pool: 'vmThreads'`, one jsdom environment per worker. D161 bounds the server suite;
the web suite still had no cap and can exhaust memory the same way.

**Decision.** `src/web/vite.config.ts` resolves `test.maxWorkers` through
`scripts/vitest-workers.mjs` with the same contract as D161: unset or empty uses
`max(1, min(4, availableParallelism()))`; a positive safe integer sets that exact count,
including above the core count; `0`, `00`, and `off` leave the key unset so Vitest uses
its own default; any other value fails config load with an error naming
`APS_TEST_MAX_WORKERS`. The config spreads the key only when defined, so the opt-out is a
true opt-out. `NODE_ENV=test` and `pool: 'vmThreads'` stay pinned, and
`viteConfig.test.ts` guards the pool, the environment pin, and the cap. The module is a
neutral location; the server cap keeps its own resolver for now, with consolidation as a
follow-up.

**Cost.** Four is the default even on a four-core host, where Vitest itself would use
three; a constrained host can set a lower exact count. The manual stress runners forward
`APS_TEST_MAX_WORKERS`, so the override reaches both stress paths. The duplicate server
resolver is a DRY cost until the consolidation follow-up lands.

## D165. Segment cycle time is pruned on the usage retention window

**Context.** `request_segment_visits` and `request_segment_turns` record every stay and
agent turn in a process segment, so they grow with request activity and have no bound.
`usage.retentionDays` already bounds raw `usage_events` after rolling spend and token
history into `usage_daily`, but the segment ledgers were deliberately left unpruned
because they have no daily rollup and deleting them shrinks all-time cycle time. Leaving
them forever while the usage ledger is bounded makes the database grow on the one table
the dashboard reads for wall and active time.

**Decision.** The startup/hourly/settings-change `UsageRetention` job applies the same
`usage.retentionDays` window to both segment tables. It deletes closed visits whose
`exited_at` is strictly before the UTC-day-aligned cutoff and turns whose `ended_at` is
strictly before it, in 1000-row batches with an event-loop yield and the shutdown check.
An open visit (`exited_at IS NULL`) is never deleted because it is the live span of an
in-flight request; each request has at most one and a terminal transition closes it.
Deletion is row-level, so a visit or turn that straddles the cutoff stays whole.
`retentionDays = 0` keeps both tables forever. The two tables prune independently and
before the usage rollup/delete path, so a missing `usage_events` table, a failed rollup,
or a failed raw delete cannot leave them unbounded. A per-table failure is reported as
`usage.segment_prune` with the table, cutoff, and deleted count only. Two indexes,
`idx_request_segment_visits_exited` (partial on non-null `exited_at`) and
`idx_request_segment_turns_ended`, serve the cutoff scans. There is no new setting,
column, table, or rollup.

**Cost.** All-time cycle time is bounded to the retained window and cannot be restored by
raising the window, while cost/token history remains continuous through `usage_daily`.
The Usage coverage note and the Config page say so. A daily cycle-time rollup, a separate
cycle-time window, and persisting segment prune counts would each be separate work.

## D166. Decision entries keep unique numbers and one block per label

**Context.** D123 carried a second `**Cost.**` paragraph, and a feature branch carried
two `## D155` headings, without failing any gate. A reader could take a stale cost or
follow an ambiguous cross-reference, and later entries landed after the wrong heading.

**Decision.** `checkDecisionEntries` in `src/web/src/doc-links.ts` reads
`docs/03-decisions.md`, requires every `## D<n>.` number to be unique, and allows at most
one paragraph-leading `**Context.**`, `**Decision.**`, and `**Cost.**` paragraph per
entry. It reports the duplicate line, label, and entry number through the same
`DocLinkProblem` shape as the link gates. The existing repository-wide docs-gate test runs
it beside `checkDocLinks`, `checkHelpLinks`, and `checkSpaHelpLinks`, so `npm run
check:docs` and `npm test` fail on a repeated heading or block. Only paragraph-leading
labels count, so prose that mentions a label, fenced code, and other bold leads such as
`**Superseded ...**` are ignored.

**Cost.** One checker and one fixture case in the existing docs-gate test; no runtime,
manifest, dependency, or API change. The scan is structural only: it cannot tell whether
a Cost paragraph is stale or whether a cross-reference points at the right entry.

## D167. A one-shot pass recovers turn models for databases the column migration missed

**Context.** D162's `migrateSegmentTurnModel` backfills `request_segment_turns.model` only
when it adds the column, so a database that already has the column skips that path even
when blank rows still have a matching `usage_events` row inside the D165 retention window.
That happens after an interim build added the column without a backfill.

**Decision.** After D162's migration and the segment indexes, `migrate()` runs a one-shot
`backfillSegmentTurnModels`. For every turn whose model is still `''` and whose `turn_id`
matches a surviving `usage_events` row with a non-null, non-empty model, it copies that
model; recorded models are never overwritten, and missing, `NULL`, or `''` event models
leave the turn unknown. A single `usage_segment_model_backfill_state` row gates the pass and
is inserted in the same transaction as the update, so a database with no recoverable rows is
not rescanned on every boot. Visits are untouched: D162 gives them no model column and
allocates wall time from their turns. No query, route, response shape, rollup, pricing, or
retention behavior changes; turns whose raw row D165 already pruned stay unknown.

**Cost.** One additive state table and one indexed join once at startup. Databases D162
already backfilled are a no-op, and the retained window still bounds what can be recovered.

## D168. Request chats are a native harness TUI behind an exclusive lease

**Context.** The request chat rendered structured clarify events through `ClarifyChat`.
That kept automation's transcript, markers, status, and usage understandable, but it
could not provide the harness's native slash commands, approval prompts, model picker, or
tool rendering without reimplementing them. A bare interactive PTY emits none of the
structured results the master depends on, and running the TUI and a headless turn against
one harness session at the same time would corrupt the conversation.

**Decision.** Keep the existing structured headless turn as the only automation driver
and run the native TUI in a request-scoped PTY while a human owns the conversation. Both
drivers share the saved harness session id (`--session-id`/`--resume` for Claude,
`--session` for OpenCode) and the generated MCP config, env, worktree, model, effort, and
plugin set. A server-side per-request lease allows one driver at a time: before a turn,
the service stops any detached TUI with a bounded Ctrl-C/SIGTERM/SIGKILL sequence; an
attached TUI that has been quiet for 60 seconds is stopped; an actively used TUI defers
the master candidate to a later cycle rather than interrupting the human. The pane shows
“master working”, disables input, and re-ensures the TUI with the same session id after
the turn. Request terminals are tagged and kept in a separate four-session pool, outside
the desktop shell list, badge, and cap. If the terminal daemon is missing, version
mismatched, or disabled, the pane shows Retry and mounts the legacy text chat.

**Alternatives.** Driving the TUI for automated turns and deriving status/markers/usage
from harness-internal transcripts was rejected for v1: it depends on undocumented log
formats and TUI input injection, and a permission prompt can stall a master turn. Making
the terminal a read-only mirror preserved automation but did not deliver the native input
and approvals that motivated the change. Always preempting the TUI was rejected because
it discards a human's in-flight line; blocking the master until a human releases control
was rejected because a forgotten pane can stall a request.

**Cost and limits.** Human TUI turns are not mirrored into the APS transcript/agent log
and do not set `agentStatus`; the harness session itself carries that context into the
next structured turn. Human TUI token usage is not recorded in the usage ledger in v1
(Claude's next resumed delta can include it; OpenCode TUI usage is unrecorded). PTY
scrollback is lost across a master handoff, though harness history is restored. Native
approval prompts can leave a human TUI waiting indefinitely, which is expected until the
idle window lets a later master turn preempt it. The daemon protocol was bumped for the
command-bearing harness create, so an older daemon must be restarted and reports
`terminal_unavailable` until then.

## D169. Human lane moves preempt the request TUI; the master waits for real input

**Context.** D168 gave each request one driver: the native harness TUI or the structured
headless turn. The lease used the generic activity timestamp, which presence, attach,
focus, resize, and replay all refreshed, and it treated any attached session inside the
60-second window as busy. A lane move to Plan, Implement, or Finalize starts a turn, so
dragging an open request returned a bare 409 lease error instead of moving it, and an
open pane could keep the master deferring every cycle.

**Decision.** Separate real human input from presence. `TerminalSessionInfo.lastInputAt`
advances only on a keystroke or paste; opening or re-ensuring a pane never invents
input, and attach/focus/resize/replay never touch it. The quiet window stays 60
seconds by default and is exposed as `APS_TERMINAL_IDLE_MS` (integer 1000–3600000). Turn
entry carries an explicit initiator: human lane moves (`dispatch`, `finalize`,
`clarify/start`, and first-message clarify) pass `preempt: true` and always stop the TUI;
a master turn leaves it false and defers only while real input is inside the window. The
stop sequence stays Ctrl-C → SIGTERM → SIGKILL with its bounded budget, and a stop that
cannot clear the PTY returns `handoff_failed` instead of starting a turn. The pane keeps
its existing master-working poll and re-ensures the same harness session id after the
turn.

**Cost.** A drag discards half-typed TUI input and is documented as explicit consent. A
pane that has never been typed in is immediately preemptible; after the first real input
it is protected for 60 seconds. The terminal protocol carries one extra informational field, and the
idle window adds one validated environment setting.

## D170. Board drag is an operator move and docked panes are drag-resizable

**Context.** The board only allowed a card to move along legal, mostly forward,
single-step transitions, and moving into Plan/Implement/Finalize started an agent turn.
Operators wanted to place a card in any lane directly. The left menu, right request
drawer, and bottom terminal also had fixed widths/heights, so a wide terminal, drawer, or
menu could not be tuned to the screen.

**Decision.** Add `POST /api/requests/:id/move` backed by `RequestRepository.moveTo`, which
sets the lane directly instead of walking the marker-driven transition graph. It refuses a
request whose agent is working, enters or closes the segment row, and the route disposes the
engine for terminal targets. The board uses it for every column: Requests sets
`clarifyStarted=false`, Plan sets `true`, and other lanes keep it. Column headers are
also draggable to reorder the lanes; the order persists in localStorage and is validated
against the six known columns. A drag changes the lane
only; it no longer starts a turn, so starting work stays an explicit action or the master's
job. Add one persisted `usePanelSize` hook and `PanelResizeHandle` for the left menu width,
right request-drawer width, cell-master drawer width, and bottom terminal height. Drawer
caps run to the viewport edge (window width − 80 px) instead of roughly half the screen,
and the menu can reach 600 px. Pointer drag, clamped bounds,
keyboard arrows, double-click reset, and localStorage per pane. Mobile keeps its existing
full-width/full-screen behavior; maximized panes ignore the stored size.

**Cost.** A drag can skip or rewind the marker workflow, so lane placement is an explicit
operator override rather than proof that the segment ran. Dragging to a terminal state
closes live work through the normal dispose path. Three panes gain persisted layout state
and a small shared hook; no dependency or server schema change.

## D171. Human TUI usage is captured from harness-owned logs

**Context.** D168 made the request chat a native harness TUI and deliberately left its
turns out of the APS transcript and usage ledger. The gap was not harmless for cost:
Claude reports cumulative usage on the next resumed headless turn, so earlier human work
could be charged to a later segment, while OpenCode TUI usage was absent entirely. The
automation path still must not parse TUI output for markers or status, and a human turn
must not create a segment turn that could advance a marker.

**Decision.** Add a best-effort adapter that reads only the harness's completed usage.
Claude uses its JSONL transcript, keeps a saved cursor for new bytes, and after recording
advances the engine's headless usage baseline to the cumulative log total so the next
resumed `--resume` delta contains only post-capture work. OpenCode reads its local v2
SQLite store read-only (no `session export` subprocess) from completed assistant messages
after a saved sequence cursor. Captured rows keep request/cell/segment attribution, use
`usage_events.source = 'human_tui'` (and the same source in `usage_daily`), and are never
written through `RequestSegmentRepository.recordTurn`. Scans run while a request TUI is
alive, before a handoff/close, and before a new PTY resets the cursor; a missing or
unreadable log/store is logged and leaves the prior behavior intact. Pricing, estimates,
budgets, and hard-cap evaluation remain shared with structured turns; `GET /api/usage`
accepts a `source` filter. Human usage captured while a TUI is already running counts
toward the next cap evaluation but does not interrupt that TUI.

**Cost.** The adapter depends on harness-internal formats: Claude's project-directory
slug and JSONL entries, and OpenCode's current `session_message` shape. A format change
degrades to no captured TUI usage rather than breaking a turn, and tests cover both
fixtures plus unreadable logs. The ledger gains one source dimension through raw and daily
storage, and a live TUI can produce more rows than a structured turn because capture is
incremental. Claude's baseline assumes its log total and resumed result total use the
same basis; if they diverge, the next headless delta is clamped at zero rather than
negative.

## D172. A master-held request terminal is observable and take-over-able

**Context.** D168/D169 make the structured master turn own the conversation and the
request pane show only “master working”. An operator who moves a request into an
automatic lane therefore cannot see the master's work or reclaim the terminal without
waiting for the turn to end.

**Decision.** While the master holds the lease, the pane renders the same live structured
chat/stream read-only and exposes **Take over**. Take over calls
`POST /api/requests/:id/harness-terminal/takeover`: it cancels the live master turn and
sets a 30-minute human hold; the master's `beforeTurn` defers while the hold is live, and
the pane re-ensures the same harness session once the turn settles. A **Hand to master**
control calls `/handback` and clears the hold immediately. A human lane move
(`preempt: true`) also clears the hold and runs the turn. Closing the pane or disposing the
request releases the hold. Typing in the reattached TUI keeps the normal real-input lease.

**Cost.** One hold map and two routes; a taken-over master turn is cancelled and retried
on a later cycle. The live view is the existing structured stream, so human TUI turns
still do not appear in it. The 30-minute hold expires automatically; it is not persisted
across a brain restart.

## D173. Documented test totals are verified against a real run in CI

**Context.** The Vitest case totals quoted in `AGENTS.md`, `README.md`, and
`docs/02-status.md` were refreshed by hand. They drifted (the docs quoted 651 web cases
while the suite ran 659), and `src/server/test/doc-counts.test.ts` could only catch the
three files disagreeing with each other, not with the suite. `vitest list --json` is not
a substitute: it lists only statically enumerable cases, so on the tree that introduced
this gate it reports 1306 server and 655 web cases against 1396 and 679 actual.

**Decision.** `scripts/check-test-counts.mjs` re-runs both suites with Vitest's JSON
reporter, reads `numTotalTests`, and compares the five quoted numbers (total, server
cases, server files, web cases, web files) plus the `AGENTS.md` `npm test` comment. It
exits 1 with one line per mismatch and 2 on a usage or tool failure. `--docs-only` skips
the suites and checks only cross-doc agreement, the sum, disk file counts, and the
comment; `scripts/check-test-counts.test.mjs` runs that mode inside `npm test` through
the existing `scripts/**/*.test.mjs` discovery. `npm run check:test-counts -- --update`
applies the test-file counts from disk to all three docs before running either suite, so
a tree that added or removed a test file does not fail the strict disk-count guard before
the refresh starts; it then runs both suites and rewrites all five numbers and the
comment while preserving the surrounding prose, so a refresh is one command. A CI step
after `npm test` runs the full check in both workflow files. The existing unit test keeps
its five cross-doc assertions and remains the first line of defence during `npm test`;
the new script owns the case counts.

**Cost.** One script, one `node:test` guard, one package script, one CI step (about four
extra minutes for a second real run), and documentation. No Vitest case is added, so the
documented totals do not move.

## D174. Screenshot captures report their rendering environment and hash churn

**Context.** Pinning the fixture clock, `TZ`/`LANG`/`LC_ALL`, the data dir, and the
terminal daemon still left the committed PNGs vulnerable to silent churn: a capture on a
different host changed ten of eleven images because the Chrome build, OS, or host font
fallback rendered text differently. The capture had no record of that environment and no
comparison against the committed bytes, so the only signal was an unexplained diff.

**Decision.** `scripts/screenshots.mjs` keeps its four Chromium launch arguments in the
frozen `CAPTURE_BROWSER_ARGS` constant and prints one environment block before the first
shot: the exact `browser.version()`, `process.platform`/`process.arch`, viewport scale,
pinned locale/timezone, the platform fonts Chromium used for the brand title's visible
text (via CDP, or `unavailable`; D180 later widened this probe to every captured route's
visible text owners), and the flags. Before publishing it compares every staged PNG's
SHA-256 with the committed file and prints `unchanged`, `changed`, or `new` per image. The
default run remains an atomic full-set refresh; the opt-in `--check-unchanged` mode
validates the same captures but writes nothing and exits non-zero on any difference. The
README states that the committed images are a rendering baseline and that a deliberate
recapture must replace the full set.

**Cost.** This reports and detects cross-host rendering drift; it does not eliminate it.
No new Chromium flags, font bundle, exact Chrome pin, or committed environment manifest is
added here; D176 and D179 add the bundled Inter and JetBrains Mono faces later. Those
stronger reproducibility changes each require a deliberate full recapture and remain
separate work.

**Superseded in part by D180.** The environment block no longer names one node's fonts:
D180 sweeps every visible text owner on every captured route before the first shot and
records the sorted family union, so `scripts/e2e/capture-environment.json` lists
`DejaVu Sans`, `DejaVu Serif`, `Inter Variable`, and `JetBrains Mono`. D176 and D179
bundle Inter and JetBrains Mono, so the DejaVu families are fallback-only for a missing
asset or an uncovered glyph. The SHA-256 comparison and `--check-unchanged` behavior
above are unchanged.

## D175. Screenshot captures pin one Chrome for Testing build and font package set (font pin superseded by D176, D179, D180, and D182)

**Context.** D174 made a capture print its rendering environment and report
staged-versus-committed byte churn, but the pixels still depended on whichever Chrome
build and host font fallback a maintainer happened to have. The SPA declared `Inter` in
`:root` and `tailwind.config.js` but shipped no font file, so every capture rasterized
the host's sans-serif. The committed images came from an unrecorded host, so the only
signal was a changed-file report and the default run would republish every differing
image without proving the new baseline was deliberate.

**Decision.** `scripts/e2e/capture-environment.json` records the approved capture
environment: the exact Chrome for Testing build (`159.0.8154.59`, Stable revision
`1739869`), platform and architecture (`linux`/`x64`), viewport and device scale, locale
and timezone, the sorted host platform font families (then `DejaVu Sans`), and the frozen
launch flags; the distro release, the pinned font packages (`fonts-dejavu-core`/
`fonts-dejavu-mono` with their versions), and the Puppeteer version are recorded as
informational because only the browser build and the families decide the pixels.
`scripts/screenshots.mjs` resolves that build from the Puppeteer cache (or
`APS_SCREENSHOT_CHROME_PATH`), prints the environment with the host details, and compares
it with the record before the first shot. A mismatch prints every expected/actual field,
the pinned install command, the pinned archive, and the required font packages, then
captures and publishes nothing and exits 1. `--accept-environment-change` is the
deliberate opt-in: it captures and atomically publishes every image and only then rewrites
the record, so a failed run cannot leave a fingerprint that describes unpublished images.
The committed images were recaptured on the pinned environment in the same change,
because a fingerprint recorded next to images from another host would make every later
run either refuse or churn. `scripts/e2e/capture-environment.mjs` stays pure for the
matcher tests, and `scripts/e2e/capture-chrome.mjs` owns the filesystem, cache resolution,
and record I/O.

**Cost.** The DejaVu families were the host fallback because Inter was not bundled yet;
the recaptured images therefore differed from the pre-pin set and were recaptured again
when D176 and D179 added the bundled faces. Changing Chrome or fonts requires the accept
flag plus a README update, which a source guard enforces by requiring the record's
version in the docs. The record pins families and the build, not byte identity: another
distro with the same Chrome and fonts can still render differently, and the advisory hash
report remains the signal for that residual drift. The baseline can only be regenerated
on a host that matches the record, and no CI job installs Chrome, so the pin is verified
by the manual two-run proof recorded in the change handoff.

**Superseded by D176, D179, D180, and D182.** Inter and JetBrains Mono are bundled now, so
the rendered families are the SPA's own webfonts and `fonts-dejavu-core` stays recorded
only as a last-resort fallback for a missing asset or an uncovered glyph. The images were
recaptured once for each bundle, as predicted here. D177 added the pinned archive
checksum, D180 extended the font probe from the brand title to every captured route, so
the record's `fonts` field is the exact family union rather than the host fallback, and
D182 narrowed the recorded package to `fonts-dejavu-core` because no captured family uses
DejaVu Sans Mono.

## D176. The SPA bundles Inter, so screenshot text no longer uses a host font

**Context.** D175 pinned Chrome and the host's platform fonts because the SPA only
*asked* for `Inter` in `:root` and `tailwind.config.js` without shipping it. Every
capture therefore rasterized whatever sans-serif the host provided (DejaVu Sans), which
meant the committed images were only reproducible on a host with those font packages, and
the fingerprint had to pin a family the product never actually owned. The Help capture had
a second hole in the same class: Mermaid labels use Mermaid's own stack, so diagram text
also came from the host.

**Decision.** Inter 4.1 (roman and italic variable faces, SIL OFL 1.1) is committed under
`src/web/public/fonts/` with the upstream license as `OFL.txt`, declared by two
`@font-face` blocks at the top of `src/web/src/styles.css` with `font-weight: 100 900`,
`font-display: block`, and a single root-absolute `url('/fonts/...')` source. There is no
`local()` source and no remote URL: a host-installed Inter or a CDN would put the
committed bytes back under someone else's control. `src/web/index.html` preloads the roman
face (`as="font"`, `crossorigin`) because the path is public and stable, which is also why
the font lives in `public/` rather than behind a hashed asset import. `font-display: block`
is deliberate: `optional` can keep the fallback for a whole first navigation and `swap`
guarantees a fallback paint plus a shift, while `block` shows no fallback text for a
same-origin asset and still degrades to the existing stack after its three-second window,
so the app renders without the asset. The public stack itself is unchanged, so the hook
`Inter` already won is now satisfied by the bundle. Before every shot
`captureStableShot` waits through `scripts/e2e/screenshot-fonts.mjs` until
`document.fonts.status` is `loaded` **and** a CSS-connected `Inter` face reports `loaded`;
the face list is the gate because `document.fonts.check()` answers true for a family with
no matching face. Mermaid's `themeVariables.fontFamily` uses the same stack so Help
diagram labels join the bundle. `src/web/public` is a web build input, so replacing the
font makes the built SPA stale.

**Cost.** The repository and every `dist` grow by about 740 KB for the two faces, which is
the price of not depending on the host; the italic face is included even though one Help
blockquote uses it, because a synthesized oblique is one more rendering input that varies
by Chrome. The relaxed README wording about host font fallback is now exact rather than
approximate: the record's `fonts` field carries the bundled family, and
`fonts-dejavu-core` is recorded only as a last-resort host fallback; D179 closes the
remaining monospace dependency and D182 drops the unused DejaVu Sans Mono package pin.
The fingerprint at this point proved only the brand-title glyphs, so a glyph Inter or
JetBrains Mono lacked still fell back silently; D180 extends it to every captured route.
Every committed image had to be recaptured once under `--accept-environment-change`,
which rewrote `fonts` and
`recordedAt` in D175's record.

## D177. The screenshot environment record carries the pinned Chrome archive checksum

**Context.** D175 pinned one Chrome for Testing build, but the record held only the
version. The Chromium revision and linux64 archive SHA-256 lived in README and decision
prose, so a deliberate `--accept-environment-change` could adopt a new build while the
record and docs kept an old checksum. The pin's purpose is to obtain exactly the browser
that produced the images; a stale checksum weakens that guarantee.

**Decision.** `scripts/e2e/capture-environment.json` records
`informational.chromeArchive = { revision, sha256 }` next to the version. The schema is 2
because the section is mandatory, and the parser validates a digit-only revision and a
64-character lowercase SHA-256; an unknown key or path fails the capture. The archive stays
informational: only the version and the existing fingerprint fields gate a capture, while
the archive documents how to obtain that build. The archive URL is derived from the
record's version/platform/arch with `chromeDownloadUrl()` instead of stored, so a platform
change cannot leave a stale URL. The environment refusal prints that URL, the revision, the
checksum, and a `sha256sum` verification hint. `scripts/screenshots.test.mjs` fails unless
the README names the record's version, revision, checksum, and derived URL.

A deliberate accept of a different Chrome version, platform, or architecture now requires
`--chrome-archive-revision=<digits>` and `--chrome-archive-sha256=<64 lowercase hex>`. The
same build carries the approved archive forward; a new build cannot reuse the old checksum.
The flags are accepted only with `--accept-environment-change`, and the record is still
written only after every image publishes.

**Cost.** At the time, the checksum was a documentation pin, not a runtime proof:
Puppeteer extracts the archive and the capture never re-downloads it, so the code could
not prove the installed bytes matched the hash. A Chrome refresh then required downloading
the archive and running `sha256sum` in addition to the accept run and README edit; the
revision comes from Chrome for Testing's known-good-versions JSON. The docs guard keeps
the record and README aligned, but a deliberately wrong checksum in both still passes. The
archive metadata is not part of the fingerprint, so a checksum-only edit does not force a
recapture.

**Superseded in part by D184.** The clean-host smoke now verifies the checksum while
downloading the recorded archive. A warm Puppeteer cache still reuses an installed browser
without re-reading the archive, so the runtime proof is the clean-host fresh download.

## D178. The request drawer screenshot documents the structured transcript

**Context.** D168 made the request drawer's Thread a native harness terminal, and the
committed `docs/screenshots/request.png` opened the pane's structured transcript because a
live harness TUI is not byte-reproducible. The image still carried the terminal header in
its `exited` state with the status dot, the worktree cwd or `exited` label, and the Close
and Reopen buttons, so the documented Thread read like a broken terminal rather than a
deliberate view.

**Decision.** The committed request image documents the **structured transcript** view.
The capture keeps the seeded transcript and the pinned `/bin/false` harness, and no mock
or recorded TUI is added. While the transcript is shown, the pane exposes
`data-view="transcript"` and omits the connection dot, the cwd/`exited`/`reconnecting`
status text, and the Close/Reopen controls; it keeps the Terminal heading, the
harness/model label, the pressed Transcript toggle, Maximize, and any held Hand to master
action. The terminal view is unchanged. The capture waits for that view attribute and the
seeded message before the shot, and the README, `AGENTS.md`, and terminal docs name the
transcript as the documented Thread view.

**Alternatives.** A recorded PTY replay or a mock TUI was rejected: harness output is
host- and version-dependent, and the terminal header renders the worktree `cwd` from the
capture's `mkdtemp` data dir, so the image would embed a random temp path or need a fake
label. Documenting the existing image without a UI change was rejected because it leaves
the dead-terminal chrome in the product screenshot.

**Cost.** The docs no longer show the product's primary harness chat, only its transcript
view, and the transcript view cannot close or reopen the terminal while it is shown
(toggle back first). The terminal view still shows its real exited state, and a future
deterministic harness replay can supersede this decision. D183 later replaced the terminal
view's worktree cwd with the request branch.

## D179. The SPA bundles JetBrains Mono, so mono text no longer uses a host font

**Context.** D176 closed the sans-serif half of the screenshot determinism hole, but the
terminal, the structured request transcript, code blocks, and every other `font-mono`
surface still resolved from the host's monospace packages. That left `terminal.png`,
`request.png`, and any mono text in the other captures dependent on
`fonts-dejavu-mono` even though the product owned its sans face. xterm made the gap worse:
it measures a cell when the terminal opens and only remeasures on a `fontFamily` or
`fontSize` change, so a terminal opened before a webfont finished loading would keep the
fallback's cell width for its lifetime.

**Decision.** JetBrains Mono 2.304 (regular and bold, SIL OFL 1.1) is committed under
`src/web/public/fonts/` as `JetBrainsMono-Regular.woff2` and `JetBrainsMono-Bold.woff2`,
with the upstream license as `OFL-JetBrainsMono.txt`. Two `@font-face` blocks in
`src/web/src/styles.css` declare the family with `font-weight: 400`/`700`,
`font-display: block`, and a single root-absolute `url('/fonts/...')` source; there is no
`local()` source and no remote URL. `src/web/index.html` preloads the regular face beside
Inter's roman face. `src/web/src/fonts.ts` owns the shared stack
(`'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`), which is
first in Tailwind's `fontFamily.mono` and in both xterm options. The mono rule disables
coding ligatures (`font-variant-ligatures: none` and `font-feature-settings: 'calt' 0,
'liga' 0`) so `->`, `=>`, and `!=` stay literal and one glyph occupies one cell. After the
regular and bold faces load, both terminal surfaces force xterm's `CharSizeService` to
remeasure by changing the family, then re-fit and publish the fitted `cols`/`rows`;
`scripts/screenshots.mjs` logs those values and refuses a terminal narrower than the
staged 120-column PTY. `scripts/e2e/screenshot-fonts.mjs` now explicitly loads every
declared Inter and JetBrains Mono face, requires every face to report `loaded`, and keeps
the face-list gate instead of trusting `document.fonts.check()`.

**Alternatives.** IBM Plex Mono was considered, but its official release ships complete
woff2 only as split subsets, which would turn one `@font-face` URL per face into a
unicode-range set. A variable face was rejected because the official JetBrains release
publishes variable TTF, not woff2, so vendoring it would require a conversion step that
the repository cannot reproduce. An italic face was rejected because no captured mono
surface uses italic; synthesized oblique stays inside the bundled roman. Letting xterm
keep its first measurement and relying on the page-level capture gate was rejected
because the glyphs would load but the cell grid would not.

**Cost.** The repository and every `dist` grow by about 187 KB for the two faces. The
public stack keeps host and generic fallbacks for a missing asset or a glyph the bundled
face does not cover, so absolute host independence is still not claimed. The environment
record's `fonts` field still named only `Inter Variable` because its CDP probe read the
brand-title node; D180 extends that probe to every captured route and records the exact
family union. Every image was recaptured once in this change; because the fingerprint did
not change, the record was not rewritten here. `src/web/public` remains a build input, so replacing either
font invalidates `src/web/dist`.

## D180. The screenshot fingerprint samples every captured route's visible text

**Context.** D175 and D176 pinned the browser and bundled Inter; D179 bundled JetBrains
Mono and made the terminal wait for both families. The environment fingerprint still
sampled one CDP node: `[data-testid="brand-title"]`. Every other text surface in the
committed images — the toolbar, tables, chat bubbles, Help copy, Mermaid labels, the
request transcript — could be rendered by an unrecorded host family. The record then
failed to describe the pixels, and `--check-unchanged` could report drift without naming
the family responsible. Bundled Inter and JetBrains Mono shrink that exposure but do not
close it: glyphs neither face covers still resolve through the host stack.

**Decision.** Before the first shot, `scripts/screenshots.mjs` now visits every captured
route state through one `CAPTURE_ROUTES` table shared with the capture loop, waits for
every bundled face via `waitForCaptureFonts()`, and probes every visible element that owns
text. The probe walks text nodes and tags their direct parents, plus visible
`input`/`textarea`/`select` controls whose value or placeholder is painted. CDP's
`DOM.querySelectorAll` and `CSS.getPlatformFontsForNode` then report every family with a
positive glyph count, and `mergePlatformFonts()` returns the sorted union. The probe is
still diagnostic-only: any CDP failure makes the whole union `null`, so an existing record
refuses and an accept run cannot write a partial pin. The exact-set comparison is
unchanged. There is no wildcard or allowlist: a deliberate fallback family must be named
in `fonts` and explained in the README. The probe page is disposable: after the sweep it
clears browser storage and closes, and the capture starts on a fresh page so pointer,
scroll, focus, and layout state cannot leak into the images. The request drawer's `/seen`
and harness-terminal `ensure` writes are blocked during the probe, so the staged unchecked
badge and the first-run terminal state survive. Only the capture page's errors count.

**Alternatives.** Probing during the capture loop was rejected because the environment
must still refuse before the first shot. A fixed selector list per shot was rejected as
brittle: test ids usually mark containers, and the app's text surfaces are nested.
Reusing one page for both the probe and the shots was rejected because storage, pointer,
scroll, focus, and route side effects can leak into the captures; a disposable probe page
plus the blocked request writes keeps the first shot clean. An expected-extras allowlist
was rejected because it weakens the refusal that makes the fingerprint useful.

**Cost.** The preflight roughly doubles route preparation and includes the Help viewport
fit, so it spends more of the existing capture deadline. It over-includes visible text
that is scrolled out of the shot; that is deliberately conservative because such a glyph
is still a host-font dependency of the captured page. Canvas-rendered xterm glyphs are not
reported by `CSS.getPlatformFontsForNode`; D179's explicit face loading and fitted-column
proof cover the terminal, while the DOM transcript and status line are sampled here. The
probe itself changes no pixels, but the record was refreshed with a real
`--accept-environment-change` run because the family set is wider; `git diff --exit-code --
docs/screenshots` proves the images did not move.

## D181. The screenshot capture pins its visible fixture root

**Context.** The Skills image renders plugin paths and the Terminal image renders the
terminal cwd. Both came from `demoRoot = path.join(os.tmpdir(), 'aps-screenshots-demo')`,
so exporting a non-default `TMPDIR` rewrote those two committed images with host-specific
paths even though the environment fingerprint did not include the temp root. A developer
can easily carry a non-default `TMPDIR` from the test suite into a capture, which made an
accidental recapture likely, and `--check-unchanged` failed on such a host.

**Decision.** `scripts/e2e/screenshot-fixtures.mjs` owns the literal visible root
`/tmp/aps-screenshots-demo` and its `plugins` and `repo` children. `scripts/screenshots.mjs`
imports those paths instead of calling `os.tmpdir()` for anything visible, removes that root
in its ordered cleanup and in the forced second-signal path, and keeps the removal before
staging as the hard-kill repair. The hidden
database, data, config, log, and XDG root still comes from
`mkdtempSync(os.tmpdir(), 'aps-screenshots-')`, so `TMPDIR` may choose that throwaway
location but cannot change a pixel. `scripts/e2e/screenshot-fixtures.test.mjs` and a source
guard in `scripts/screenshots.test.mjs` fail if the visible paths become host-temp-derived.
The two-run proof now gives each capture its own `TMPDIR` under the driver's throwaway
root; a future leak fails the hash comparison instead of depending on the caller's temp
dir.

**Alternatives.** Adding the effective temp root to the capture fingerprint was rejected
because it would document host-specific bytes instead of preventing them and would require
a record schema bump. Recapturing every image under the current temp root was rejected
because it would make the baseline depend on whichever host captured it. Moving all
throwaway storage under `/tmp` was rejected because it would ignore a caller's temp space
and change unrelated cleanup behavior.

**Cost.** The visible root is shared, as it already was under the default `TMPDIR=/tmp`. Every
exit removes it best-effort — a successful run, a failed run, a `SIGINT`/`SIGTERM` interrupt,
and the forced second signal — and the removal before staging repairs a hard kill, so a
capture that stops running cannot leave a seeded repository behind. Since D189 the capture
also serializes that shared root with a sibling lock, so overlapping runs fail fast instead
of deleting each other's fixtures. `scripts/clean-test-tmp.mjs` also reaps a leftover by
exact name when the OS temp dir is the root's parent. A platform other than the approved
linux-x64 baseline still needs a deliberate `--accept-environment-change` recapture, and
changing the literal root remains a two-image recapture rather than a routine refresh.

## D182. The capture pins only the DejaVu package that supplies a rendered family

**Context.** D179 bundled JetBrains Mono for the terminal, transcript, code blocks, and
every other `font-mono` surface, and D180 widened the environment fingerprint to every
captured route. The record still pinned both `fonts-dejavu-core` and
`fonts-dejavu-mono` because the first host-fallback probe named DejaVu Sans Mono. After
D179 no captured family used that face: the terminal and all mono UI text resolve to
JetBrains Mono. The remaining DejaVu families are `DejaVu Sans` and `DejaVu Serif`, used
for symbols outside the bundled faces, and both are supplied by `fonts-dejavu-core`.
`fonts-dejavu-mono` is only a package dependency of `fonts-dejavu-core`.

**Decision.** `scripts/e2e/capture-chrome.mjs` probes only `fonts-dejavu-core`, the
committed record names only that package under `informational.fontPackages`, the
clean-host workflow installs only that package, and the README/AGENTS/status prose explain
that `fonts-dejavu-mono` is an implementation dependency rather than a captured family.
The family fingerprint is unchanged: `DejaVu Sans` and `DejaVu Serif` remain deliberate
host fallbacks, while DejaVu Sans Mono is no longer part of the capture contract. No PNG
recapture is needed because the matched font families and pixels do not change;
`--check-unchanged` proves the images did not move.

**Alternatives.** Keeping both package pins was rejected because it claims a host family
the capture never renders. Removing `fonts-dejavu-core` as well was rejected until a
bundled symbol face covers the glyphs Inter and JetBrains Mono lack; otherwise the capture
would either lose those glyphs or depend silently on whatever the host has. Adding a
symbol face in this change was rejected as a separate, larger recapture.

**Cost.** A Debian host that installs `fonts-dejavu-core` still gets
`fonts-dejavu-mono` through apt's dependency graph; the record now documents the package
that actually supplies a painted family rather than every package installed. A future
fully host-independent capture still needs the symbol-fallback follow-up.

## D183. The request terminal header shows the request branch, not its worktree path

**Context.** D168 made the request drawer's Thread a native harness terminal. Its header
used the session's absolute `cwd` (`$APS_DATA_DIR/worktrees/<id>`) as the only location
label. That path is host-specific, can be long, and names the checkout rather than the
branch; the drawer already showed `requests.branch` as a metadata pill.

**Decision.** In the terminal view, the header's status slot shows the branch stored on
the request (typically `aps/<id>`, a legacy `sbox/<id>`, or the branch an existing
worktree is checked out on) instead of `session.cwd`. The busy, exited, and reconnecting
labels keep their precedence. A null branch renders no location text; the SPA does not
synthesize a branch name and does not fall back to the absolute path. The transcript view
still omits the status slot, and the desktop `TerminalPanel` keeps its shell cwd.

**Alternatives.** Showing the cwd's basename was rejected because it is the worktree id,
not a branch. Deriving `aps/<id>` in the SPA was rejected because it duplicates the
server's branch naming and can disagree with a legacy or custom checkout. Adding the
branch to the harness-terminal status response was deferred because the drawer already
owns `requests.branch` and is the only caller; a first ensure can still leave the label
empty until the request reloads.

**Cost.** A fresh terminal ensure can create `aps/<id>` after the drawer loaded its
request, so the header can stay blank until a reload. The header no longer tells the
operator where the checkout lives; the request metadata pill and the terminal API still
expose the path when needed.

**Superseded (D188).** The deferred status field was added: `HarnessTerminalStatus`
carries `branch`, and the drawer applies the value the pane's post-ensure status read
reports, so a first ensure fills the label without a reload. The remaining "blank until a
reload" cost now applies only when that status read fails. Everything else above stands:
the header still shows the stored branch and never the worktree path.

## D184. The clean-host smoke proves the pinned Chrome archive checksum during install

**Context.** D177 recorded the Chrome for Testing revision and linux64 archive SHA-256 in
`scripts/e2e/capture-environment.json`, but only as documentation.
`resolveChromeArchivePin()` checked the shape and refused to carry a checksum to a
different build; it never compared the value with the bytes. The README guard therefore
repeated whatever the record said, so a typo or a checksum copied from the previous build
survived both the capture and the clean-host smoke. `@puppeteer/browsers`
`install({ expectedHash })` already verifies the SHA-256 while downloading and reports both
expected and actual values on a mismatch, and the smoke already downloads the pinned
archive on a clean runner.

**Decision.** `scripts/e2e/install-capture-chrome.mjs` reads the committed record through
the existing loader, maps the recorded platform/arch to the `@puppeteer/browsers` platform
id, and calls `install({ browser: 'chrome', buildId, platform, cacheDir, expectedHash })`.
The helper uses the same `PUPPETEER_CACHE_DIR` fallback as the capture, prints the resolved
executable path, and fails with the underlying integrity error and the expected checksum on
a mismatch. It refuses a record for another platform or architecture instead of installing
a browser the capture cannot launch. An opt-in `--verify` mode downloads the archive into a
fresh throwaway cache directory with `unpack: false`, re-hashes the returned file, prints
the verified digest, and removes the directory without touching the real cache. The
directory must be fresh because `install({ unpack: false })` returns an existing archive
path before hashing. `deploy/screenshot-smoke-workflow.yml` replaces the
unverified `npx puppeteer browsers install` step with the helper and keeps the pinned
Puppeteer install for the cache layout. `scripts/screenshots.test.mjs` still requires the
README to name the recorded version, revision, checksum, URL, and verified helper, and
`scripts/e2e/install-capture-chrome.test.mjs` proves the target resolution, the exact
`expectedHash` call, the mismatch failure, the opt-in verify path, and the
unsupported/host-mismatch paths without a network or a browser. The environment refusal
now names the helper alongside the plain install command and `sha256sum` fallback.

**Alternatives.** Downloading the archive separately in the workflow and running
`sha256sum` was rejected: `install({ expectedHash })` already performs the check on the
download the workflow needs, and a second download doubles the transfer and the failure
surface. Adding `puppeteer` or `@puppeteer/browsers` to `package.json` was rejected because
Puppeteer remains an optional proof dependency. Making the checksum part of the
environment fingerprint was rejected because it would force an image recapture for
metadata that does not change pixels.

**Cost.** The default check still runs only when the helper downloads. If the build is
already in the Puppeteer cache, `install()` returns the existing executable before reading
the archive, so a warm local run is reported as a reuse, not a fresh proof. Proving the
record on a warm cache needs the opt-in `--verify` mode, one extra archive download, and
network access, so it never runs in `npm test`, lint, or the default install path. The
default reuse message and the capture refusal hints name that command when the record
carries an archive hash. The clean-host smoke remains the fresh-install-plus-capture proof.
A changed Chrome build still needs its own download and checksum in the record, and a
checksum-only edit still does not force a recapture. The helper depends on
`@puppeteer/browsers` exposing `expectedHash`; the pinned Puppeteer 26.0.0 resolves
`@puppeteer/browsers` 3.3.1, and the record's informational Puppeteer 26.1.0 resolves
3.3.2, both of which support it.

## D185. A board drop must start in this board

**Context.** `Board.tsx` moved a request on any drop that carried a request id on
`text/plain`: `dropRequest()` fell back to the payload when its own drag ref was empty. It
also accepted a lane reorder from any drag carrying `application/x-aps-column`. Text copied
out of a log or terminal, or a card dragged from another tab, could therefore move a
request. An aborted drag could also leave the ref behind when its card unmounted mid-drag,
so a later foreign drop reused it. Every lane called `preventDefault()` on `dragover` as
well, so a foreign drag lost its browser behaviour and still showed a drop highlight.

**Decision.** A drop changes the board only when this board saw the matching `dragstart`:
the React drag ref authorizes a card move and the `draggingColumn` state authorizes a lane
move. The payload is cargo, not proof. A card sets `application/x-aps-request` because
Firefox cancels a drag whose `dragstart` sets no data, and the id is no longer written to
`text/plain`, so dragging a card into an editor or terminal cannot paste a request id. The
ref is cleared on drop, on `dragend`, and when a reload leaves the dragged card off the
board. A foreign drag gets no `preventDefault`, no `dropEffect`, and no highlight, so the
browser's own drop handling survives. Unknown lane ids stay ignored.

**Alternatives.** Validating only the payload was rejected: a MIME type is forgeable by any
same-origin script and is exactly what a foreign drag carries. Trusting `text/plain` but
requiring the id to resolve was rejected because that is the current bug with extra steps.
Gating on `event.dataTransfer.types` was rejected because `getData` is unreadable during
`dragover`, and the React ref already expresses "started here" without a second signal.
Adding an unmount cleanup was rejected because a ref dies with its component; the reload
path is the one that matters.

**Cost.** A card dragged from another tab or window no longer moves a request; the operator
must drag it in the board that renders it. A foreign drop no longer has its browser default
suppressed, which is the intended behaviour change. The board keeps two drag types and one
more gate per handler; there is no server, schema, or API change.

## D186. The capture bundles both symbol faces and records no host font package

**Context.** D179 bundled Inter and JetBrains Mono, D180 widened the environment
fingerprint to every captured route, and D182 narrowed the host package pin to
`fonts-dejavu-core` because no captured family used DejaVu Sans Mono. The remaining host
dependency supplied `DejaVu Sans` and `DejaVu Serif` for symbols outside the bundled
faces. The captured UI uses `☰` (U+2630), `✎` (U+270E), `⏸` (U+23F8), and `⤡`/`⤢`
(U+2921/U+2922), none of which Inter or JetBrains Mono covers. Noto Sans Symbols 2 (OFL)
covers the menu, edit, and pause glyphs but omits U+2921/U+2922; Noto Sans Math (OFL)
covers those and the arrow block.

**Decision.** `src/web/public/fonts/` commits the Noto Sans Symbols 2 and Noto Sans Math
woff2 subsets with their OFL texts. `styles.css` declares both faces at weight 400 with
`font-display: block`, app-origin URLs, and narrow `unicode-range` values that exclude
Basic Latin (`U+2300-23FF, U+25A0-27BF` and `U+2190-21FF, U+2900-297F`). Every stack
(`:root`, Tailwind sans/mono, `MONO_FONT_STACK`, and `MERMAID_FONT_FAMILY`) puts the
primary face first and the symbol faces after it, so a symbol face can only supply a
missing glyph. The capture gate loads both symbol faces with an explicit glyph sample
because their `unicode-range` excludes the default space. Mermaid waits for the same
faces before rendering because it measures a literal `sans-serif` alongside the configured
family and picks the larger box; a `body > svg text` rule with `!important` pins both the
temporary measurement text and the rendered labels to the bundled stack, so diagram
geometry cannot follow the host's generic font. `CAPTURE_FONT_PACKAGES` is empty,
`readFontPackages` does not run `dpkg-query` with no package names, and the record carries
`"informational.fontPackages": []`. The clean-host workflow installs no font package,
purges any DejaVu package, fails if `fc-list` still finds a DejaVu family, and runs a
committed-byte `--check-unchanged` pass on that host; the shell smoke refuses a DejaVu
host as well.

**Alternatives.** Keeping `fonts-dejavu-core` was rejected because it preserves the host
dependency D182 could not remove. A single Noto Sans Symbols 2 face was rejected because
it lacks U+2921/U+2922, which the drawer and terminal maximize buttons render. Bundling
DejaVu Sans was rejected because its Bitstream Vera/Arev license is not the OFL/Apache
choice this work requires. Replacing the maximize glyphs with covered characters was
rejected because it changes UI copy to work around a font gap. Adding a font parser
dependency for a cmap coverage test was rejected; the bounded ranges plus the clean-host
capture probe are the proof.

**Cost.** The web build grows by roughly 650 KB of woff2 assets and two license files. A
future symbol outside the pinned ranges will fall back to the host, so the capture probe
fails and the range or face must be extended deliberately. This change requires a full
11-image recapture in one `--accept-environment-change` run; the Chrome build, viewport,
locale, flags, and archive pin do not move.

**Superseded in part by D187.** The same two Noto faces are now committed as exact subsets
with narrower ranges (about 6 KB total), while the family names, stacks, licenses, record,
and committed images stay as decided here.

## D187. The bundled symbol faces are exact subsets, not the full Noto fonts

**Context.** D186 removed the host font dependency by committing the full Noto Sans
Symbols 2 and Noto Sans Math woff2 files (about 650 KB together) with broad ranges. The
captured UI needs only six code points: `☰` (U+2630), `✎` (U+270E), and `⏸` (U+23F8)
from Symbols 2, and `↳` (U+21B3), `⤡`/`⤢` (U+2921/U+2922) from Math. Everything else in
those ranges is unrendered, and a broad range would silently paint a future glyph from the
bundled face instead of surfacing a new host dependency.

**Decision.** `src/web/public/fonts/` keeps the same two OFL faces and file names, but each
is now a fontTools subset of the D186 source containing only those code points.
`styles.css` narrows the `unicode-range` values to `U+23F8, U+2630, U+270E` and
`U+21B3, U+2921-2922`; the family names, every stack, `CAPTURE_FONT_FACES`, the Mermaid
face wait, and the record are unchanged. `fontAssets.test.ts` pins the exact range literals
and a 20 KB size ceiling, and the capture gate's Math sample drops U+21BA because Inter
covers it.

The subsets were generated once from the committed woff2 sources with
`pyftsubset --flavor=woff2 --layout-features='' --no-recommended-glyphs`, retaining
outlines, advances, and hinting. A pinned-Chrome canvas comparison at 12, 14, 18, and 28 px
found zero differing bytes for all six glyphs, and `--check-unchanged` proves the four
committed images did not move, so no recapture or record change is needed. The OFL text
declares no Reserved Font Name, so the family names stay unchanged.

**Alternatives.** Keeping the full faces was rejected because the build pays about 650 KB
for six glyphs and the broad ranges hide future drift. Bundling DejaVu subsets was
rejected for D186's license reason. Dropping `☰`/`⏸` was rejected because the exact subset
covers them for 2.8 KB and the mobile menu and paused transcript are real UI states.
Adding a font parser to the test suite was rejected; the exact range literals and the size
ceiling are the guard.

**Cost.** Regenerating a subset needs fontTools offline; there is no build-time dependency.
A future symbol in these faces must be added to the subset and the range deliberately, or
it falls back to the host and the probe reports it. The record, family union, and images
are unchanged.

## D188. The harness-terminal status carries the request branch

**Context.** D183 made the request terminal header show `requests.branch` and deliberately
deferred returning that value from the harness-terminal API, because the drawer already
held the row. Its cost was real: the first ensure is what creates a fresh request's
worktree and stores `aps/<id>`, and the drawer only reloads on mount or after its own
actions, so a new request showed no location until it was remounted. Reloading the row was
not an option: `RequestDetail`'s loader also rebuilds the editable form, which would
revert unsaved title, body, or model edits.

**Decision.** `HarnessTerminalStatus` carries `branch` (the request's stored branch or
null), filled from the row `status()` already reads, so no extra repository read and no
new endpoint. `RequestHarnessTerminal` reports the value from every status response it
already receives — the read after a successful ensure, the busy poll, the exit
classification, and takeover/hand-back — through an `onBranch` callback held in a ref so
its identity cannot re-run the ensure effect. `RequestDetail` applies it with an
id-guarded patch of `request.branch` only, which updates both the pane header and the
metadata pill while `form`, `digest`, and the transcript are left alone. The drawer also
remembers the last non-empty branch per request id and fills it back into a row that lands
without one, so a full-row read that was already in flight when the ensure stored the
branch cannot clear the label again. A response that omits the field (an older server), or
that carries no branch, is ignored, so the last known branch stands. The header still
renders null, empty, or whitespace-only branches as no location and never falls back to
`session.cwd`.

**Alternatives.** Reloading the request after ensure was rejected because it discards
in-progress edits and refetches clarify, commands, and skills for one label. Widening
`TerminalEnsureResult` was rejected because it is the terminal backend's shape, shared
with the desktop panel's ensure. A separate branch endpoint or a client-side poll was
rejected because the pane already reads status at exactly the moment the branch appears.
Synthesizing `aps/<id>` in the SPA stays rejected under D183.

**Cost.** The status response gains one field, and the post-ensure read (already issued
for the human hold) now also updates the drawer. If that read fails, the label still waits
for a reload, and the drawer still does not learn about a branch created by a master
headless turn while it sits open; that path has no status read and is tracked separately.

## D189. The capture serializes its shared visible fixture root with a sibling lock

**Context.** D181 pinned the visible fixture root to `/tmp/aps-screenshots-demo`, so every
capture on a host removes and reseeds the same `plugins/` and `repo/` tree. Nothing
recorded ownership: a normal refresh, `--check-unchanged`, `--output-dir`, a second
invocation of `scripts/screenshot-byte-stability.mjs`, or another shell could start while a
capture was rendering, delete its fixtures, and leave the first run failing
nondeterministically or publishing an image missing the fixture text.

**Decision.** `scripts/screenshots.mjs` acquires `/tmp/aps-screenshots-demo.lock` as the
first statement of `capture()`, before it removes the root. `scripts/e2e/screenshot-lock.mjs`
owns the policy: `writeFileSync(..., { flag: 'wx' })` for exclusive creation, a JSON
payload naming the tool, pid, host, and start time, and a held-lock exit that prints the
path and holder and returns through the existing `{ refused: true }` path. A lock is stale
only when it is past `LOCK_MAX_AGE_MS` (15 minutes, three times the five-minute capture
deadline), or when its pid on the same host is gone; a foreign host cannot have its pid
probed, so it relies on the age bound. An empty or partial payload is live for
`LOCK_WRITE_GRACE_MS` (10 seconds) while its writer finishes. Recovery logs one line,
removes the stale file, and retries the exclusive create once; a lost race is reported
instead of retried. Release is synchronous, idempotent, and only unlinks a lock whose pid
and start time still match the acquiring run; `cleanup()` releases it after the browser,
server, daemon, demo-root, and staging teardown, and `forceCleanup()` releases it on the
forced signal path. A run that refuses the lock never acquires it, so its own cleanup
leaves the holder's fixture root in place.

**Alternatives.** A per-run `mkdtempSync` root was rejected because D181 needs the visible
path in the Skills and Terminal pixels. Waiting for the lock and starting when it clears
was rejected because a silent queue hides a long or wedged run; failing fast names the
holder in one line. A lock inside the root was rejected because the capture deletes the
root itself, and an agent-wide lock directory was rejected because no other script shares
this policy. Distributing the lock across hosts was rejected because the capture is a
same-host operation.

**Cost.** Two captures on one host no longer overlap; the second exits non-zero and CI must
serialize screenshot jobs instead of relying on retries. A shared `/tmp` across hosts can
block for up to 15 minutes after a foreign hard kill, and a pid reused inside that window
is recovered by the same age bound rather than by liveness.

## D190. The capture refuses before staging when the pinned fixture root has no space

**Context.** D181 pinned the visible fixture root to `/tmp/aps-screenshots-demo`, so
`TMPDIR` chooses only the hidden database/data/config tree. A host whose `/tmp` had 24 MiB
free on a 7.9 GiB tmpfs removed the previous fixture tree and then died later with an
`ENOSPC` from an unrelated seed or browser write, after the lock and the destructive
removal; the failure named neither the pinned root nor the missing resource. That
filesystem also holds the sibling lock, the hidden SQLite/WAL tree, and — under the default
`TMPDIR=/tmp` — Puppeteer's throwaway browser profile.

**Decision.** `scripts/e2e/screenshot-fixtures.mjs` owns
`SCREENSHOT_FIXTURE_REQUIRED_BYTES = 256 MiB`, `readFixtureRootSpace()` (a `statfs` read
that walks to the nearest existing ancestor on `ENOENT`/`ENOTDIR` and fails closed on any
other error), and `describeFixtureRootSpace()`. `scripts/screenshots.mjs` runs the check at
module scope after the build and Chrome refusals and before the stale-staging sweep, the
hidden `mkdtempSync` tree, the shared-root lock, and `rmSync(demoRoot)`, then exits 1 with
the pinned root, the probed filesystem, the required and available bytes, and the
statement that `TMPDIR` cannot relocate the root. The refusal is read-only and never falls
back to another root; tests inject `statfs`, and a source guard fails if the check is
removed or moved after the sweep, temp tree, lock, or removal. 256 MiB is a precondition,
not a reservation: a filesystem that fills after the check can still fail with `ENOSPC`,
and a `TMPDIR` on another disk does not exempt the `/tmp` fixture root.

**Alternatives.** A small floor sized only for the fixture tree's few kilobytes was
rejected because the same filesystem carries the lock, the hidden tree, and the default
browser profile, so it would let the observed host reach the same late failure. Moving the
root under pressure was rejected because it recaptures every image and reintroduces the
host-dependent pixels D181 removed. A write probe was rejected because it cannot state how
much the seed needs and would create and delete state on a path that must stay read-only.
Gating inodes as well as bytes was rejected: the 256 MiB floor already excludes the
realistic exhaustion, and a filesystem with that much free space but no inodes requires a
deliberately tiny `nr_inodes`.

**Cost.** A host whose `TMPDIR` is on real disk still needs 256 MiB free on `/tmp` even
though the visible tree itself is small, so a capture that would have fit can now refuse;
`--allow-missing-puppeteer` exits before the check and is unaffected. A filesystem that
fills after the check still fails with `ENOSPC`, and inode-only exhaustion on a non-default
mount is not diagnosed.

## D191. Retained canonical branches are archived or deleted only by reviewed policy

**Context.** D7/D72 keep a request's `aps/<id>` branch after its worktree is removed and
auto-retire only legacy `sbox/<id>` refs because those moves cannot lose commits. A
terminal request can still leave an `aps/<id>` head, or another retained head found by a
unique-commit audit, whose commits are not reachable from `main`. Some such heads contain
content already represented on `main`, some hold superseded or abandoned work, and some
hold unique work. Deleting them merely because their request is terminal could lose
unrepresented commits, while keeping every canonical branch forever leaves obsolete refs.
The existing `migrate:branches` CLI and sweeper do not prune canonical branches (D72's
separate-work note).

**Decision.** Archival and deletion of retained unique-commit heads after content triage
is manual, remote-only, and review-gated. It never changes automatic legacy `sbox/*`
behavior. No terminal hook, sweeper, or existing CLI may archive or delete a canonical
`aps/*` or `impl/*` branch automatically. Each cleanup needs a separate reviewed execution
request listing every exact branch name, reviewed full 40-character SHA, terminal owner
state, content-triage class and evidence, requested action, and reviewer approval before
mutation. Local refs and worktrees, and `requests.branch` rows, are not changed by this
remote cleanup.

Every deletion requires fresh verification at the exact reviewed SHA that ownership is
terminal and the branch still exists. Target only that exact remote `refs/heads/<branch>`;
never use a wildcard, prefix match, `--prune`, force-push, or mass cleanup. Skip the
default or a protected branch and any branch checked out in a worktree. `unknown` classes,
moved or unclassified heads, unknown/ambiguous owners, non-terminal requests, and missing
proof fail closed and stay retained with the blocker recorded; an absent head is a no-op.

- **`merged-content`:** delete-eligible without an archive only after fresh Git evidence at
  the reviewed SHA proves the changes are represented on current `origin/main` (ancestor,
  all `git cherry` entries `-`, patch-id/tree match, or explicit mapping to named main
  commits). The reviewed evidence is the audit record. If the head moved or proof no longer
  holds, re-triage and re-review instead of deleting.
- **`superseded/dropped`:** archive before deleting. Create a lightweight tag directly at
  the reviewed commit named
  `refs/tags/archive/<original-branch>/<full-40-char-sha>` on `origin`. From a fresh fetch
  or remote lookup, verify that the tag resolves to the reviewed SHA and the branch still
  points there before deleting. Reuse an existing tag only when it points at the same SHA;
  abort on a different SHA and never force-push or overwrite. Archive tags are retained
  indefinitely by default, and removing one requires a separate reviewed request. Restore
  only when the branch name is absent with
  `git branch <original-branch> refs/tags/archive/<original-branch>/<full-40-char-sha>`,
  never force-overwriting an existing branch.
- **`unique work`:** retain the branch untouched. Route it to an accountable owner to land
  or explicitly abandon. It becomes `merged-content` only after live proof that its changes
  are on `main`, or `superseded/dropped` only after an accountable owner explicitly
  abandons it and that decision is reviewed.

After deletion, verify that the remote branch is absent and any required archive tag still
resolves to the reviewed SHA. Record the exact commands, their results, and any partial
failure in that execution request; stop the affected branch on a mismatch, protected-branch
refusal, or partial failure. This policy adds no executor or automated enforcement.

**Alternatives.** Letting the terminal transition or sweeper delete canonical branches was
rejected because it cannot prove content is represented on `main` and would risk unique
work. Deleting every triaged head was rejected because superseded commits not on `main`
would be unrecoverable. Deleting superseded heads without an archive was rejected because
the branch is then the only remaining reference. Archiving merged-content heads was
rejected because their content is already retained on `main`; adding archive tags for every
merged head would be ref churn. Automatic archive-tag expiry was rejected because the tag
may be the only copy of abandoned work. Local-only rescue refs or external bundles were
rejected because another operator or host cannot discover them from the public remote.

**Cost.** Cleanup remains a manual, reviewed operation, so branches and archive tags
accumulate until an execution request is approved and run. Merged-content heads may lose
their original branch ref after deletion, though their content remains on `main`. Archive
tags for superseded work are indefinite unless separately reviewed for pruning. This
decision ships documentation and guardrails only; it does not implement a branch-cleanup
command or add automated enforcement.
