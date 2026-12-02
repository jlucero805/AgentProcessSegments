# Terminal sessions

The desktop terminal is server-owned by a detached **terminal daemon**. A browser
WebSocket **attaches** to a terminal session; hiding the panel or losing the connection
only detaches. The PTY keeps running and its scrollback is replayed on the next attach,
including after the brain restarts.

## Lifecycle

- **New terminal:** `POST /api/terminals` asks the daemon to create one PTY in
  `APS_TERMINAL_CWD`.
- **Hide panel (`×`):** unmounts the panel and closes its WebSocket. The shell keeps
  running; it stays visible in `GET /api/terminals`.
- **Reload:** the panel open flag and the selected session id are stored in
  `localStorage` under `aps-terminal-layout:v1`. A reload reopens the panel when it was
  open and reattaches to the same session when it still exists, replaying up to the last
  200 KB of output. Maximize is session-only and returns to the normal height.
- **Reopen Terminal:** the SPA lists existing sessions, restores the stored session when
  it is still present, and otherwise attaches to the newest live session (or the newest
  exited one when none are live).
- **Close tab (`×` in the session strip):** `DELETE /api/terminals/:id` kills the PTY and
  removes it from the list. This is the only UI action that ends a shell.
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
- `GET /api/terminal` reports `{available, cwd, sessions, persistent}`. A missing,
  stale, or version-mismatched daemon reports `available: false`; create/close/attach
  return `503 terminal_unavailable` rather than waiting or silently degrading.

## UI

The terminal panel has:

- a session strip with `#1 cwd`, `#2 cwd`, status dot, and a per-session close button
- `+` for a new session
- **Reconnect** for the active session
- **Maximize/Restore**
- **Hide** (does not kill the shell)

The sidebar **Terminal** button shows a `(n)` count whenever sessions exist, even when
the panel is hidden, so detached shells are never invisible.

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
GET    /api/terminal          status: available, cwd, sessions, persistent
GET    /api/terminals         visible sessions (id, shell, cwd, pid, attached, alive)
POST   /api/terminals         {cols?, rows?} -> create
DELETE /api/terminals/:id     close/kill a session
GET    /ws/terminal?sessionId=…&cols=…&rows=…
```

Socket frames:

- server → client: `{t:'ready', session}`, `{t:'buffer', data}`, `{t:'data', data}`,
  `{t:'exit', code}`, `{t:'closed'}`, `{t:'error', message}`
- client → server: `{type:'input', data}` and `{type:'resize', cols, rows}`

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
