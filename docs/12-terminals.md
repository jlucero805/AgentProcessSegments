# Terminal sessions

The desktop terminal is server-owned. A browser WebSocket **attaches** to a terminal
session; hiding the panel or losing the connection only detaches. The PTY keeps running
and its scrollback is replayed on the next attach.

## Lifecycle

- **New terminal:** the panel's `+` calls `POST /api/terminals` and always creates one
  PTY in `APS_TERMINAL_CWD`.
- **Open panel (auto-attach):** the panel calls `POST /api/terminals/ensure`. The server
  returns the newest live session (or the newest exited one when none are live) and
  creates a shell only when the list is empty. The check and the spawn are synchronous,
  so two tabs opening at the same moment share one session instead of spawning two.
  `ensure` also returns the full session list, so the strip renders without a second
  request.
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
- **Brain restart:** PTYs do not survive a process restart; the list starts empty. A
  normal brain shutdown calls `closeAll()` so the child shells are reaped explicitly.
- **Limit:** up to four sessions total. When all four slots are full, creating another
  evicts the oldest exited sessions first; it returns an error only when all four
  sessions are still alive, instead of leaking an invisible shell.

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
GET    /api/terminal          status: available + cwd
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

A closing WebSocket only detaches; it never calls `kill`.

## Safety

- `APS_TERMINAL=0` disables creation and the UI action.
- `APS_TERMINAL_CWD` sets the starting directory.
- The route is a direct shell with no auth of its own; keep the brain loopback-only or
  behind an authenticated tunnel.
- The terminal is independent of every harness/agent session and transcript.
