# Terminal sessions

The desktop terminal is server-owned by a detached **terminal daemon**. A browser
WebSocket **attaches** to a terminal session; hiding the panel or losing the connection
only detaches. The PTY keeps running and its scrollback is replayed on the next attach,
including after the brain restarts.

## Lifecycle

- **New terminal:** the panel's `+` calls `POST /api/terminals` and asks the daemon to
  create one PTY in `APS_TERMINAL_CWD`. After the create succeeds the panel re-reads
  `GET /api/terminals`, so exited tabs evicted by the cap disappear from the strip
  immediately and the new shell becomes active. If that refresh fails, the new tab stays
  visible and the refresh error is surfaced. While the panel is still opening or a create
  is in flight, `+` is disabled and a synchronous guard coalesces repeated clicks, so one
  panel cannot spawn a second shell alongside its initial `ensure` or a rapid double
  click. Once the panel is idle, every deliberate `+` remains additive.
- **Open panel (auto-attach):** the panel calls `POST /api/terminals/ensure`. The daemon
  returns the newest live session (or the newest exited one when none are live) and
  creates a shell only when the store is empty. The daemon runs the check and the spawn in
  one synchronous store call, so two tabs opening at the same moment share one session
  instead of spawning two. A brain restart keeps that guarantee: a replacement client's
  `ensure` returns the same live id with `created: false` and does not add a session.
  `ensure` also returns the full session list, so the strip renders without a second
  request.
- **Hide panel (`×`):** unmounts the panel and closes its WebSocket. The shell keeps
  running; it stays visible in `GET /api/terminals`.
- **Reload:** the panel open flag and the selected session id are stored in
  `localStorage` under `aps-terminal-layout:v1`. A reload reopens the panel when it was
  open and reattaches to the same session when it still exists, replaying up to the last
  200 KB of output. A saved id that no longer exists is discarded rather than opened: the
  panel selects the `ensure` result and persists only that replacement id. Maximize is
  session-only and returns to the normal height.
- **Reopen Terminal:** the panel restores the stored session when it is still present,
  and otherwise attaches to the newest live session (or the newest exited one when none
  are live) from the `ensure` response.
- **Same-origin tabs:** every create, close, and applied `ensure` writes an opaque nonce
  to `localStorage` under `aps-terminal-sessions:v1`. Other tabs with the panel open
  re-fetch `GET /api/terminals` and reconcile their session strip. A visible panel also
  re-reads the list every 5 s and immediately when the tab becomes visible or the window
  is focused, which catches natural exits, evictions from another client, and a missed
  signal; hidden panels pause. Only the list is
  shared; each tab keeps its own WebSocket, input, and scrollback. If the selected
  session was closed in another tab, the panel falls back to the newest live session
  (or the newest exited one when none are live). The signal carries no session data,
  never closes a session, and a failed background refresh is silent.
- **Close tab (`×` in the session strip):** `DELETE /api/terminals/:id` kills the PTY and
  removes it from the list. This and **Close exited** are the only UI actions that end a
  shell. A `404` means the session was already gone (closed in another tab, evicted by a
  create, or killed externally), so the tab is removed without an error. Other failures
  are reported and keep the tab so the operator can retry.
- **Close exited:** the header's **Close exited** button closes every session with
  `alive: false`, oldest-first, through the same `DELETE /api/terminals/:id` route. It
  never touches a live shell, treats a 404 for an already-gone session as success,
  continues past other failures, and reports the first one. After the run it refreshes
  this panel, the sidebar badge, and sibling tabs.
- **Closed while opening:** if the panel unmounts before the `ensure` response is applied,
  it deletes the shell it created with `DELETE /api/terminals/:id?onlyIfUnattached=1`.
  That guard returns 409 instead of killing a session another tab has already attached
  to; the cleanup swallows 409 and 404.
- **Shared session lost before attach:** if another tab's conditional cleanup deletes a
  session this tab adopted from `ensure` before its first WebSocket attaches, the daemon
  returns `terminal session not found` and closes with `1008`. The panel makes one fresh
  `ensure` call and attaches to the returned session. The attempt is once per panel mount:
  if it fails, returns the same id, or the replacement also disappears, the panel clears
  the stale id and surfaces the error instead of retrying. A recovery that created a shell
  but was discarded because the panel closed or the user switched tabs is deleted with the
  same `onlyIfUnattached=1` guard.
- **Natural `exit`:** the session remains in the list as `alive: false` until explicitly
  closed or a new create needs its slot, so a dead shell is visible rather than silently
  orphaned.
- **Brain restart / deploy / crash:** the daemon is a separate systemd user unit, so the
  shell and scrollback survive. The panel keeps its terminal on screen, shows
  `reconnecting…`, and reattaches automatically when the new brain process lists the same
  ids, pids, and timestamps; no click is needed.
- **Daemon restart / host reboot:** the shell process dies with the daemon; the list
  starts empty. Use `systemctl --user restart agent-process-segments-terminal` only when
  you accept losing the shells.
- **Brain upgrade / cutover:** `deploy/upgrade-vps.sh` installs or replaces a missing/changed
  `agent-process-segments-terminal.service` and its managed `zz-aps-upgrade-paths.conf`
  drop-in for non-default paths. `deploy/cutover-vps.sh` reconciles the unit on the default
  layout. Neither restarts or stops an active daemon. A changed unit, drop-in, or protocol
  needs the explicit daemon restart above; it applies on the next daemon start otherwise.
  The cutover warns without failing when the unit cannot be installed.
- **Brain shutdown:** in daemon mode the brain only disposes client sockets, so the
  shells keep running; the explicit in-process fallback still calls `closeAll()`.
- **Two tabs on one shell:** both attach to the same session, but only the tab in the
  focused browser window owns resizing. Switching tabs or windows transfers ownership on
  focus; a tab in a visible but unfocused window is a passive viewer and never resizes the
  PTY. See [Resize ownership](#resize-ownership).
- **Limit:** up to four desktop shells and, separately, up to four request harness
  terminals. At each cap, exited sessions are evicted oldest-first; creation is refused
  only when all four in that pool are alive. Request terminals cannot consume a desktop
  slot, and closing one never evicts a shell.

## Daemon and socket

- `deploy/agent-process-segments-terminal.service` runs
  `node src/server/dist/terminal/daemon-main.js` in its own cgroup.
- The socket is `$APS_DATA_DIR/terminal.sock` by default, overridable with
  `APS_TERMINAL_SOCKET`. The socket directory is `0700` and the socket is `0600`; the
  daemon opens no TCP port.
- The brain never spawns the daemon. A daemon started as a brain child would die with the
  service cgroup on restart.
- The screenshots proof is not the brain: `scripts/screenshots.mjs` starts its own daemon
  on the throwaway temp socket so the terminal capture stays daemon-backed without a host
  service. It pins the same data dir and socket for both children and stops the daemon
  during cleanup. Before staging the demo board it asserts the pins still require the
  daemon backend and keep the socket inside the temp data dir.
- `APS_TERMINAL_DAEMON=0` is an explicit opt-out that keeps the old in-process PTYs for
  local work. Do not use it on a VPS: sessions then stop with the brain and
  `GET /api/terminal` reports `persistent: false`.
- `GET /api/terminal` reports
  `{available, cwd, sessions, alive, exited, persistent, unavailableReason?}`.
  `sessions` is the total, `alive + exited` equals it, and an older daemon that predates
  the split reports its total as live so the SPA keeps the legacy badge. A missing,
  stale, or version-mismatched daemon reports `available: false`; create/close/attach
  return `503 terminal_unavailable` rather than waiting or silently degrading.
  `unavailableReason` is `'disabled'` when `APS_TERMINAL=0` deliberately turns the
  terminal off (including a reachable daemon whose own store is disabled), and
  `'daemon-unavailable'` when an enabled brain cannot get a status answer from the
  daemon. It is absent when `available: true` and from older servers; clients that ignore
  it keep working.

## UI

The terminal panel has:

- a session strip with `#1 cwd`, `#2 cwd`, status dot, and a per-session close button
- `+` for a new session, labelled with the four-session limit and automatic exited-tab
  eviction; when all four are running it says to close one first
- **Close exited** only while an exited tab exists; closes only dead tabs and leaves
  running shells alone
- automatic reconnect after a transient drop, with a `reconnecting…` status while it
  waits; an oversized input (`1009`) instead prints a notice and leaves the session ready
  for a manual reconnect
- **Reconnect** to force an immediate retry and reset the backoff
- **Maximize/Restore**
- **Hide** (does not kill the shell)
- a status line naming the backend

The status line under the header reads `Persistent — shells survive a brain restart` when
a reachable daemon owns the sessions. It reads `In-process: shells stop when the brain
restarts` for `APS_TERMINAL_DAEMON=0` and for older servers that omit `persistent`.

If `aps-terminal-layout:v1` restored an open panel and `GET /api/terminal` reports
`available:false`, `unavailableReason` decides what the panel does. A
`daemon-unavailable` backend shows an explicit **Terminal unavailable** notice with a
dismiss button and outage-specific copy instead of silently disappearing. A `disabled`
terminal renders no panel or notice at all, even with a stored open layout; the stored
open flag is left intact so re-enabling the terminal restores the previous preference.
The sidebar **Terminal** action stays hidden while unavailable, and neither state makes a
terminal API call. An older server that omits `unavailableReason` keeps the combined copy
that covers both a disabled terminal and an unreachable daemon.

The sidebar **Terminal** button shows the session counts whenever sessions exist, even
when the panel is hidden, so detached shells are never invisible. The badge names exited
tabs instead of folding them into a live-looking number:

- no sessions: `Terminal`
- live only: `Terminal (2)`
- mixed: `Terminal (2 live, 1 exited)`
- exited only: `Terminal (1 exited)`

The visible text, `aria-label`, and `title` all carry the same counts. Against an older
server that returns only the total, the badge falls back to `Terminal (n)`.

Hiding is intentionally not the same as closing a tab. The session remains on the VPS and
is visible when you reopen the panel or reload the SPA; reload restores the panel and the
tab you were on rather than starting from a blank strip.

The request drawer's **Thread** pane is a native harness terminal: a real PTY running
`claude` or `opencode` in the request worktree, with the same generated MCP config,
model/effort, plugins, and saved harness session id the structured turn path uses. It
supports typing, approvals, slash commands, scrollback replay, resize/focus ownership,
and reattach across reloads. Closing it keeps the harness conversation; reopening resumes
the same session. The header identifies the checkout by the request branch; a request with
no branch yet shows no location. The first ensure is what creates a fresh request's
worktree, so the header follows the branch that ensure stores: the terminal status read
the pane already makes after an ensure reports it, and the drawer applies it without
reloading the request or discarding unsaved edits. A request read that was already in
flight when the ensure stored the branch cannot clear it again. The cell-master and KB
chats still use the structured Chat/Terminal/Agent log renderer; their Terminal mode
remains a transcript renderer and does not attach to a PTY.

The pane's **Transcript** toggle shows the read-only structured transcript of the same
conversation, so it also omits the master-working and unavailable banners, the closed
notice, and the text chat those states show below the terminal, along with the terminal
status, request branch, and Close/Reopen controls: the chat would repeat the same thread,
and the transcript never attaches to the PTY. Toggling the transcript off restores the
banners, the notice, and the chat. A turn the browser did not start still lands here: the
drawer follows the live turn's text under a **working…** bubble while it runs and swaps in
the saved transcript when it ends, so the pane never shows a thread that stopped at the
moment the drawer opened.

### Request harness terminals and the single-driver lease

- **One owner at a time.** A request conversation is either human-owned (a browser is
  attached to its harness PTY) or master-owned (the structured turn is running). The
  server enforces the lease; the browser cannot type into a master-owned session.
- **Real input owns the lease.** Only a keystroke or paste updates the lease clock.
  Attach, detach, focus, resize, and replay traffic do not. Opening or re-ensuring a pane
  never invents input, so a loaded but unused pane is immediately eligible for a master
  takeover; the first real keystroke starts the window. The window
  is 60 seconds by default and configurable with `APS_TERMINAL_IDLE_MS` (1000–3600000 ms,
  integer).
- **A lane move is not consent.** Dragging a request to another lane calls
  `POST /api/requests/:id/move`, which sets the lane directly and starts no turn. It is
  refused with `409 BUSY` while a turn is live or the agent is working. It leaves an
  attached human TUI alone, except that a move to a terminal lane (`done` or `dropped`)
  disposes the request and closes its TUI through the normal dispose path. Moving into
  Requests clears `clarifyStarted` and moving into Plan sets it, but the move itself
  starts no work; an explicit action or the cell master may start a turn later.
- **Explicit turn starts preempt the TUI.** Start clarify, the first clarify message,
  Dispatch, and Finalize are requests to run a turn. The server stops the TUI with the
  bounded Ctrl-C → SIGTERM → SIGKILL sequence, starts the turn, and any half-typed input
  is lost (documented). A stop that cannot clear the PTY returns `409 handoff_failed`, starts
  no turn, and leaves the live harness session listed and attachable so it can be inspected
  or stopped again. That failure is a terminal operation error, not daemon unavailability.
- **Master handoff.** Before a master `start`/`send`, the engine asks the terminal service
  for the conversation. With no attached terminal it stops any detached harness TUI, then
  runs the existing headless turn (`claude -p … --resume` / `opencode run --session`).
  With an attached terminal it preempts only after the real-input idle window; fresh input
  defers the master candidate to a later cycle (counted as skipped) rather than
  interrupting a human. Preemption is the same bounded stop, and the headless turn starts
  only after the PTY is gone.
- **While the master runs.** The request terminal WebSocket closes, but the pane keeps a
  live read-only view of the structured turn and offers **Take over**. Taking over cancels
  the current master turn, holds the conversation for the operator (30 minutes, or until
  **Hand to master**), and re-ensures the TUI once the turn settles. An explicit turn
  start clears the hold; a move between active lanes does not, and a move to a terminal
  lane releases it by disposing the request. The harness conversation is resumed, not
  restarted; PTY scrollback is not preserved.
- **Human TUI usage.** The server reads the harness's own completed turn usage while the
  TUI is alive (on a bounded poll), just before a handoff/close, and before resetting the
  cursor for a new PTY. Rows keep the request cell and current process segment but use
  `source = 'human_tui'` and never create a `request_segment_turns` row, so markers and
  status automation stay on the structured path. Claude reads its JSONL transcript and,
  after recording, advances the saved headless usage baseline to the log total so the
  next resumed `--resume` delta does not charge the same tokens twice. OpenCode reads its
  local SQLite session store read-only; it does not shell out to `session export`.
  A missing or unreadable log/store is logged and treated as no human usage, preserving
  the previous behavior. Captured rows count toward budgets, caps, and pricing like any
  other usage, but they do not interrupt an already-running human TUI.
- **Pools.** Request harness sessions are tagged `kind: 'harness'` with a request key,
  harness, conversation id, and config fingerprint. They are excluded from the desktop
  terminal list, sidebar badge, and four-shell cap. They have their own cap of four with
  oldest detached/exited eviction; a create is refused only when all four are attached.
- **Config changes.** Harness/model/effort/plugin/cwd changes alter the fingerprint, so
  the next attach stops the live TUI with the bounded Ctrl-C → SIGTERM → SIGKILL sequence
  and starts the replacement only after the old PTY has exited; if the old process cannot
  be confirmed gone, the ensure fails instead of running two drivers. A live replacement
  waits for that exit; an already-exited PTY is replaced without waiting. Calls for one
  request key are serialized across daemon clients: a stop queued behind an in-flight
  replacement stops the replacement too, and closing the old session while its replacement
  is still waiting cancels that replacement instead of spawning an orphan afterward.
  `DELETE /api/terminals/:id` closes that exact session id; use the key-scoped harness stop
  to clear whichever generation is current. Changing only the model or effort keeps the
  session id; changing the harness gets a fresh one.
- **Fallback.** A missing/version-mismatched daemon or `APS_TERMINAL=0` shows an actionable
  notice with Retry and mounts the legacy request text chat, so the request stays usable.
  A missing or crashing harness binary shows the exit plus Reopen.

The cell-master and KB chats also offer an **Agent log** view: a live, read-only feed of the adapter's
raw stdout/stderr lines for the current turn, with a bounded scrollback. It strips ANSI
and control sequences, adds no PTY, color emulation, or agent input, and is cleared when
the turn ends. Unlike the server terminal panel, nothing in Agent log is persisted.

## API and socket

```text
GET    /api/terminal          status: available, cwd, sessions (total), alive, exited, persistent
GET    /api/terminals         visible sessions (id, shell, cwd, pid, attached, alive)
POST   /api/terminals         {cols?, rows?} -> create (always a new shell)
                              400 {error:'terminal', message} when all four are live
POST   /api/terminals/ensure  {cols?, rows?} -> {session, created, sessions}
DELETE /api/terminals/:id     close/kill a session
DELETE /api/terminals/:id?onlyIfUnattached=1
                              204 closed / 409 attached / 404 missing
GET    /ws/terminal?sessionId=…&cols=…&rows=…
POST   /api/requests/:id/harness-terminal/ensure  {cols?, rows?} -> request TUI
GET    /api/requests/:id/harness-terminal         available, owner, session, agentStatus
DELETE /api/requests/:id/harness-terminal         close the request TUI
```

The attach `cols`/`rows` are optional and ownership-aware: they size the PTY only when no
tab owns it. A panel in the focused browser window sends them; a hidden or unfocused panel
omits them and claims the correct size when its window regains focus.

Socket frames:

- server → client: `{t:'ready', session}`, `{t:'buffer', data}`, `{t:'data', data}`,
  `{t:'exit', code}`, `{t:'closed'}`, `{t:'error', message}`
- client → server: `{type:'input', data}`, `{type:'resize', cols, rows}`, and
  `{type:'focus', cols?, rows?}`

## Resize ownership

A PTY has one size, so a session has one resize owner. `focus` claims ownership and may
carry the claiming tab's `cols`/`rows`; a later `focus` from another attachment transfers
ownership. While an owner exists, only its `resize` frames reach `node-pty`.

The browser panel claims ownership when its socket confirms the attach (`ready`) while
its window is focused, when the window regains focus, when the tab becomes visible again,
and when the terminal body is clicked. Here "focused" means
`document.visibilityState === 'visible'` and `document.hasFocus()`. A tab in a visible but
unfocused window is a passive viewer: it keeps its socket and scrollback but sends no
`focus` or `resize` frames. The panel sends `resize` only while focused and omits
`cols`/`rows` from the attach URL while hidden or unfocused, so a background window never
sizes the shell. If focus is inside DevTools or another application, the current owner
keeps the size until the page regains focus.

If the owner detaches, ownership clears; the next `focus` claims it, or a `resize` applies
under the no-owner fallback. That fallback is also the compatibility path: an older client
that only sends `input`/`resize` never claims focus, so a single tab and the original
last-write-wins behavior still work. The daemon carries the same frames and keeps
`TERMINAL_PROTOCOL_VERSION` unchanged; an older daemon ignores `focus` and falls back to
legacy resizing.

## Transport and recovery

- Scrollback is stored as chunks and joined only when a client attaches. It is capped at
  200,000 UTF-16 units. Trimming drops whole chunks until the retained text starts in
  ANSI ground state, so a replay never begins inside a CSI/OSC/DCS sequence or between a
  surrogate pair. Both the daemon-owned and in-process backends use the same store.
- Each socket has an 8 MiB outbound backlog cap. If `bufferedAmount` plus the next frame
  would exceed it, the server stops sending, detaches that attachment, and closes with
  `1013` (`terminal output backlog exceeded`). After five seconds it terminates the
  socket if the close has not completed. Other attachments and the PTY are unaffected.
- Inbound is bounded too. One WebSocket message may be at most 1 MiB; `ws` rejects a
  larger frame with `1009` before the route sees it. A decoded `{type:'input', data}`
  string may be at most 256 KiB (UTF-16 units); a longer one closes the socket with
  `1009` (`terminal input too large`) and is never written to the PTY. Non-string
  `data` is ignored. Both limits are defensive: an ordinary clipboard paste fits, but a
  very large one can reach them and produces the visible notice below. The frame cap
  also applies to `/ws`.
- Frames are accepted as soon as the upgrade completes. Until the backend attachment
  exists, validated `input`/`resize`/`focus` actions are held in a bounded FIFO (1 MiB
  of raw frame bytes) and then applied in arrival order after `ready`. Overflow closes
  with `1009` (`terminal pre-attach backlog exceeded`) and detaches; malformed frames
  are still ignored immediately.
- Every 30 s the server pings; a socket that misses a pong is terminated and detached, so
  a half-open connection cannot keep collecting output.
- The SPA reconnects automatically after a transient close (`1001`, `1006`, `1012`,
  `1013`, and other abnormal codes except `1009`) with 1 s, 2 s, 4 s, 8 s, 16 s, then
  30 s delays, repeating at 30 s while the panel stays open. It keeps the xterm instance
  and the visible scrollback during the wait, and shows `reconnecting…`.
- An oversized input close (`1009`) is not retried. The panel writes a red
  `paste too large — input was not sent; split it into smaller chunks, then press
  Reconnect` notice into the scrollback, shows `error`, and keeps the session and
  scrollback in place. The close only detached the socket; the PTY is still running, so
  **Reconnect** attaches again once the operator has split the paste.
- Before each attempt it probes `GET /api/terminals`. The probe is expected to fail while
  the brain restarts, so a failure only schedules the next delay. A session missing from
  the list, or listed as `alive: false`, ends the loop and falls back to the normal
  selection/empty behavior.
- After a successful `ready` frame the panel refreshes the list so `alive`/`attached`
  settle and resets the backoff to 1 s. The first `buffer` of a reattach resets the
  terminal before writing the daemon's full replay, so output is not duplicated.
- A sibling tab's create/close/`ensure` is announced by a `storage` event on
  `aps-terminal-sessions:v1`. The panel re-fetches `GET /api/terminals`, keeps the
  current id while it still exists, and otherwise reapplies the normal selection rule.
  This path only reads the list: it never closes a session, writes to xterm, or sends
  input, and it does not sync scrollback or attachment state between tabs.
- A visible panel also reconciles the same list every 5 s and immediately on
  visible/focus. The poll is quiet on failure, skips while hidden, keeps at most one
  background request in flight, and applies only a response that a newer request or local
  create/close has not superseded. It catches exits, evictions, and external-client
  changes that the same-origin storage ping cannot signal.
- It does **not** reconnect after a shell `exit`/normal close (`1000`), a `closed` frame,
  a missing session (`1008`) once the one-shot recovery below is spent, an oversized
  input (`1009`), a terminal error (`1011`), when the panel unmounts, or when the session
  tab changes. Manual **Reconnect** resets the backoff and connects at once but does not
  grant another automatic recovery.
- A `1008` whose error frame is exactly `terminal session not found` is the one exception:
  the first such frame in a panel mount triggers one `POST /api/terminals/ensure` and
  attaches to the returned session. A later not-found, including one for the replacement,
  is fatal and never starts another ensure, so a deleted session or an unresponsive daemon
  cannot loop the panel. The mount-time ensure and its conditional cleanup are unchanged.

A closing WebSocket only detaches; it never calls `kill`. The browser-facing frames are
unchanged by the daemon; the brain proxies them over a versioned NDJSON Unix socket.

## Safety

- `APS_TERMINAL=0` disables creation and the UI action.
- `APS_TERMINAL_CWD` sets the starting directory. The brain sends it to the daemon.
- `APS_TERMINAL_SOCKET` moves the daemon socket; `APS_TERMINAL_DAEMON=0` forces the
  in-process backend.
- Both units must use the same `APS_DATA_DIR` (or the same explicit socket path), `PATH`,
  and `HOME`; otherwise the brain cannot find the daemon or shells start with the wrong
  environment.
- The route is a direct shell. Its `/api/terminals` calls and `/ws/terminal` upgrade use
  the exact Host allowlist and the same-origin guard; an unknown `Host` is rejected with
  `403 forbidden_host` before attach, and a foreign browser `Origin` is rejected. There is
  no in-process operator auth (D160). `/health` stays public. Keep the brain loopback-only
  or behind an authenticated tunnel. See `docs/15-security-model.md`.
- The terminal is independent of every harness/agent session and transcript.
