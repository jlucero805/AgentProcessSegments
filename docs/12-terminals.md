# Terminal sessions

The desktop terminal is server-owned by a detached **terminal daemon**. A browser
WebSocket **attaches** to a terminal session; hiding the panel or losing the connection
only detaches. The PTY keeps running and its scrollback is replayed on the next attach,
including after the brain restarts.

## Lifecycle

- **New terminal:** the panel's `+` calls `POST /api/terminals` and asks the daemon to
  create one PTY in `APS_TERMINAL_CWD`.
- **Open panel (auto-attach):** the panel calls `POST /api/terminals/ensure`. The daemon
  returns the newest live session (or the newest exited one when none are live) and
  creates a shell only when the store is empty. The daemon runs the check and the spawn in
  one synchronous store call, so two tabs opening at the same moment share one session
  instead of spawning two. `ensure` also returns the full session list, so the strip
  renders without a second request.
- **Hide panel (`×`):** unmounts the panel and closes its WebSocket. The shell keeps
  running; it stays visible in `GET /api/terminals`.
- **Reload:** the panel open flag and the selected session id are stored in
  `localStorage` under `aps-terminal-layout:v1`. A reload reopens the panel when it was
  open and reattaches to the same session when it still exists, replaying up to the last
  200 KB of output. Maximize is session-only and returns to the normal height.
- **Reopen Terminal:** the panel restores the stored session when it is still present,
  and otherwise attaches to the newest live session (or the newest exited one when none
  are live) from the `ensure` response.
- **Close tab (`×` in the session strip):** `DELETE /api/terminals/:id` kills the PTY and
  removes it from the list. This is the only UI action that ends a shell.
- **Closed while opening:** if the panel unmounts before the `ensure` response is applied,
  it deletes the shell it created with `DELETE /api/terminals/:id?onlyIfUnattached=1`.
  That guard returns 409 instead of killing a session another tab has already attached
  to; the cleanup swallows 409 and 404.
- **Natural `exit`:** the session remains in the list as `alive: false` until explicitly
  closed, so a dead shell is visible rather than silently orphaned.
- **Brain restart / deploy / crash:** the daemon is a separate systemd user unit, so the
  shell and scrollback survive. A new brain process lists the same ids, pids, and
  timestamps and reattaches normally.
- **Daemon restart / host reboot:** the shell process dies with the daemon; the list
  starts empty. Use `systemctl --user restart agent-process-segments-terminal` only when
  you accept losing the shells.
- **Brain shutdown:** in daemon mode the brain only disposes client sockets, so the
  shells keep running; the explicit in-process fallback still calls `closeAll()`.
- **Limit:** up to four sessions total. At the cap, exited sessions are evicted
  oldest-first; creation is refused only when all four are alive.

## Daemon and socket

- `deploy/agent-process-segments-terminal.service` runs
  `node src/server/dist/terminal/daemon-main.js` in its own cgroup.
- The socket is `$APS_DATA_DIR/terminal.sock` by default, overridable with
  `APS_TERMINAL_SOCKET`. The socket directory is `0700` and the socket is `0600`; the
  daemon opens no TCP port.
- The brain never spawns the daemon. A daemon started as a brain child would die with the
  service cgroup on restart.
- `APS_TERMINAL_DAEMON=0` is an explicit opt-out that keeps the old in-process PTYs for
  local work. Do not use it on a VPS: sessions then stop with the brain and
  `GET /api/terminal` reports `persistent: false`.
- `GET /api/terminal` reports `{available, cwd, sessions, alive, exited, persistent}`.
  `sessions` is the total, `alive + exited` equals it, and an older daemon that predates
  the split reports its total as live so the SPA keeps the legacy badge. A missing,
  stale, or version-mismatched daemon reports `available: false`; create/close/attach
  return `503 terminal_unavailable` rather than waiting or silently degrading.

## UI

The terminal panel has:

- a session strip with `#1 cwd`, `#2 cwd`, status dot, and a per-session close button
- `+` for a new session
- **Reconnect** for the active session
- **Maximize/Restore**
- **Hide** (does not kill the shell)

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

The request and cell-master chats also offer a **Terminal** view, but that is a rendering
mode over the agent transcript. It does not create, attach to, or send input to a PTY
session described in this document.

The same toolbar offers an **Agent log** view: a live, read-only feed of the adapter's
raw stdout/stderr lines for the current turn, with a bounded scrollback. It strips ANSI
and control sequences, adds no PTY, color emulation, or agent input, and is cleared when
the turn ends. Unlike the server terminal panel, nothing in Agent log is persisted.

## API and socket

```text
GET    /api/terminal          status: available, cwd, sessions (total), alive, exited, persistent
GET    /api/terminals         visible sessions (id, shell, cwd, pid, attached, alive)
POST   /api/terminals         {cols?, rows?} -> create (always a new shell)
POST   /api/terminals/ensure  {cols?, rows?} -> {session, created, sessions}
DELETE /api/terminals/:id     close/kill a session
DELETE /api/terminals/:id?onlyIfUnattached=1
                              204 closed / 409 attached / 404 missing
GET    /ws/terminal?sessionId=…&cols=…&rows=…
```

Socket frames:

- server → client: `{t:'ready', session}`, `{t:'buffer', data}`, `{t:'data', data}`,
  `{t:'exit', code}`, `{t:'closed'}`, `{t:'error', message}`
- client → server: `{type:'input', data}` and `{type:'resize', cols, rows}`

## Transport and recovery

- Scrollback is stored as chunks and joined only when a client attaches. It is capped at
  200,000 UTF-16 units. Trimming drops whole chunks until the retained text starts in
  ANSI ground state, so a replay never begins inside a CSI/OSC/DCS sequence or between a
  surrogate pair. Both the daemon-owned and in-process backends use the same store.
- Each socket has an 8 MiB outbound backlog cap. If `bufferedAmount` plus the next frame
  would exceed it, the server stops sending, detaches that attachment, and closes with
  `1013` (`terminal output backlog exceeded`). After five seconds it terminates the
  socket if the close has not completed. Other attachments and the PTY are unaffected.
- Inbound WebSocket messages are capped at 1 MiB of encoded bytes by the `ws` server
  (`maxPayload`). A larger message is rejected with `1009` before the route parses it, and
  the cap is plugin-wide, so it covers every WebSocket route the brain serves.
- A decoded `input.data` string is capped at 256 KiB (262,144 UTF-16 code units). A longer
  string closes the socket with `1009` (`terminal input too large`), detaches that
  attachment, and is never written to the PTY; later frames cannot write either. A
  non-string `data` is ignored, as is malformed JSON, so a single bad frame does not have
  to tear down the shell. The frame cap counts encoded bytes while this cap counts UTF-16
  units, so a JSON-escaped or multi-byte payload can hit the 1 MiB frame cap first; both
  paths close with `1009`. 256 KiB is far above a normal clipboard paste.
- Every 30 s the server pings; a socket that misses a pong is terminated and detached, so
  a half-open connection cannot keep collecting output.
- The SPA reconnects automatically after a transient close (`1001`, `1006`, `1011`,
  `1012`, `1013`, and other abnormal codes) with 500 ms, 1 s, 2 s, 4 s, and 8 s delays,
  up to five attempts. Each attempt builds a fresh xterm and replays the bounded
  scrollback, so output is not duplicated.
- It does **not** reconnect after a shell `exit`/normal close (`1000`), a `closed` frame,
  a missing session (`1008`), when the panel unmounts, or when the session tab changes.
  The manual **Reconnect** button resets the attempt count.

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
- The route is a direct shell. Its `/api/terminals` calls and `/ws/terminal` upgrade are
  same-origin-checked like the rest of the API, but there is no in-process user auth:
  keep the brain loopback-only or behind an authenticated tunnel.
- The terminal is independent of every harness/agent session and transcript.
