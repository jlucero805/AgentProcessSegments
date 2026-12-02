# Terminal sessions

The desktop terminal is server-owned. A browser WebSocket **attaches** to a terminal
session; hiding the panel or losing the connection only detaches. The PTY keeps running
and its scrollback is replayed on the next attach.

## Lifecycle

- **New terminal:** `POST /api/terminals` creates one PTY in `APS_TERMINAL_CWD`.
- **Hide panel (`×`):** unmounts the panel and closes its WebSocket. The shell keeps
  running; it stays visible in `GET /api/terminals`.
- **Reopen Terminal:** the SPA lists existing sessions and attaches to the most recent
  one, replaying up to the last 200 KB of output.
- **Close tab (`×` in the session strip):** `DELETE /api/terminals/:id` kills the PTY and
  removes it from the list. This is the only UI action that ends a shell.
- **Natural `exit`:** the session remains in the list as `alive: false` until explicitly
  closed, so a dead shell is visible rather than silently orphaned.
- **Brain restart:** PTYs do not survive a process restart; the list starts empty.
- **Limit:** up to four sessions total. If all four are open, creating another returns an
  error instead of leaking an invisible shell.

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
is visible when you reopen the panel or reload the SPA.

The request and cell-master chats also offer a **Terminal** view, but that is a rendering
mode over the agent transcript. It does not create, attach to, or send input to a PTY
session described in this document.

The same toolbar offers an **Agent log** view: a live, read-only feed of the adapter's
raw stdout/stderr lines for the current turn, with a bounded scrollback. It strips ANSI
and control sequences, adds no PTY, color emulation, or agent input, and is cleared when
the turn ends. Unlike the server terminal panel, nothing in Agent log is persisted.

## API and socket

```text
GET    /api/terminal          status: available + cwd
GET    /api/terminals         visible sessions (id, shell, cwd, pid, attached, alive)
POST   /api/terminals         {cols?, rows?} -> create
DELETE /api/terminals/:id     close/kill a session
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
  surrogate pair.
- Each socket has an 8 MiB outbound backlog cap. If `bufferedAmount` plus the next frame
  would exceed it, the server stops sending, detaches that attachment, and closes with
  `1013` (`terminal output backlog exceeded`). After five seconds it terminates the
  socket if the close has not completed. Other attachments and the PTY are unaffected.
- Every 30 s the server pings; a socket that misses a pong is terminated and detached, so
  a half-open connection cannot keep collecting output.
- The SPA reconnects automatically after a transient close (`1001`, `1006`, `1011`,
  `1012`, `1013`, and other abnormal codes) with 500 ms, 1 s, 2 s, 4 s, and 8 s delays,
  up to five attempts. Each attempt builds a fresh xterm and replays the bounded
  scrollback, so output is not duplicated.
- It does **not** reconnect after a shell `exit`/normal close (`1000`), a `closed` frame,
  a missing session (`1008`), when the panel unmounts, or when the session tab changes.
  The manual **Reconnect** button resets the attempt count.

A closing WebSocket only detaches; it never calls `kill`.

## Safety

- `APS_TERMINAL=0` disables creation and the UI action.
- `APS_TERMINAL_CWD` sets the starting directory.
- The route is a direct shell with no auth of its own; keep the brain loopback-only or
  behind an authenticated tunnel.
- The terminal is independent of every harness/agent session and transcript.
