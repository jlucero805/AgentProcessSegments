# Security model

**Status:** built. The server auth core, the SPA login/logout flow, the MCP/script client
credentials, and the exact `Host` allowlist are implemented: the operator token,
`auth_sessions`, the `aps_session` cookie, `/api/auth/*`, the default-deny API/WebSocket
guard, the browser login/logout screen, the bundled `aps`/proof/operator clients, and the
exact name boundary for every request. This page is the decision record and the contract
they implement. `docs/02-status.md` is the built versus not-built authority.

The brain is a single-operator service. It binds `127.0.0.1:7391` by default, and the
tunnel or reverse proxy in front of that port is the audience gate. This model keeps
that gate and adds defence in depth: one in-process operator credential, a browser
session, and an exact name boundary for every request.

## Today's boundary

- `APS_HOST` defaults to `127.0.0.1`; a non-loopback bind is refused at startup unless
  `APS_ALLOW_REMOTE_BIND=1` is set. `APS_AUTH` defaults to on; `APS_AUTH=off` is a
  loopback-only escape hatch and refuses `APS_ALLOW_REMOTE_BIND=1` entirely.
- One operator token comes from `APS_AUTH_TOKEN` or `<dataDir>/auth-token` (created with
  mode `0600` on first start, path printed, value never logged). The SPA exchanges it once
  for a host-only session cookie and offers a visible **Log out**; non-browser HTTP
  clients send it as a bearer header.
- Every request's raw `Host` must match an exact allowlist, checked before routing
  (including `/health` and the SPA). Unknown names get `403 forbidden_host`. Loopback,
  the concrete bind host, and `APS_ALLOWED_ORIGINS` hostnames are trusted by default;
  `APS_ALLOWED_HOSTS` adds more.
- Every `/api/*` request and `/ws*` upgrade is default-deny except the three
  `/api/auth/*` routes. `/health`, `/`, `/assets/*`, and the SPA fallback stay public.
- Every `/api/*` request and `/ws*` upgrade with a foreign browser `Origin` is rejected
  with `403 forbidden_origin` before routing. A missing `Origin` is treated as a
  non-browser client and allowed. `APS_ALLOWED_ORIGINS` adds exact public origins for a
  reverse proxy that rewrites `Host`.
- The origin check compares the request `Host` with the `Origin` hostname. The exact
  `Host` allowlist runs first, so a page at `evil.example` that resolves to `127.0.0.1`
  and presents `Origin: http://evil.example` with `Host: evil.example` fails
  `forbidden_host` instead of passing on the agreeing pair.

## Goals and non-goals

### Goals

- Authenticate one operator over HTTP and WebSocket without a login service.
- Deny every API and socket request that is not authenticated, except the login surface.
- Reject a request whose `Host` is not an explicitly allowed name.
- Preserve loopback development, the bundled `aps` MCP proxy, smoke/e2e scripts, and the
  existing terminal/session contracts.
- Keep the tunnel or SSO as the audience gate; this is defence in depth, not a
  replacement for it.
- Ship without a new runtime dependency.

### Non-goals

- Multi-user accounts, roles, per-request authorization, or an audit log per user.
- OIDC, SAML, SSO, or a hosted identity provider inside the brain.
- Password hashing or password reset. The credential is a high-entropy token.
- Encryption at rest, a secret manager, or protection from a same-user local process.
- Per-integration API keys or scopes.
- TLS termination inside the brain. The tunnel terminates TLS.

## Threat model

### Assets

- Full brain control: request workflows, worktrees, cells, prompts, notifications, and
  the knowledge base.
- The desktop PTY shell and anything the operator can reach from it.
- Provider credentials available to agent shells.
- The repository and the operator's workspace.

### Attackers and layers

| Attacker | What they can try | Layer that stops it |
| --- | --- | --- |
| Internet without the tunnel | Connect to the public name | The tunnel/SSO and the loopback bind |
| Misconfigured tunnel or SSO | Reach `/` or `/api` anonymously | Operator token and session; no anonymous API |
| DNS-rebinding page | Make its own name resolve to loopback, then call the API | Exact `Host` allowlist and session |
| Cross-origin page | Send a credentialed request to the brain's real host | Origin check, `SameSite=Strict` cookie, and session |
| Malicious local process | Read the token file or call loopback | Same-OS-user boundary; the token file is `0600` |
| Another user on a shared host | Read the token or connect to loopback | OS file permissions and the loopback bind |
| Malicious browser extension | Act inside the authenticated page | Not fully preventable; see residual risks |
| CSRF | Submit a state-changing request from another site | `SameSite=Strict`, host-only cookie, and Origin check |
| Token replay | Reuse a leaked token | TLS/tunnel; rotation; no token in URLs or logs |

The host-only `aps_session` cookie is important: it is scoped to the brain's exact host,
not a parent domain. A rebound page at `evil.example` has no cookie for the brain, so the
auth guard also rejects the request even if the name check were bypassed. `SameSite=Strict`
keeps the cookie off cross-site requests and top-level navigations; the SPA's own
same-origin fetches still carry it.

### Why same-origin is not enough

The existing check answers "did this browser page come from the same hostname as the
request?" A rebound page makes both answers `evil.example`. It does not prove the
hostname belongs to the brain, and it does not prove the caller is the operator. The
design adds two independent answers:

1. **Is this a name the operator configured?** The `Host` allowlist is exact and
   default-deny for unknown names.
2. **Is this the operator?** The session cookie is host-only, `HttpOnly`, and backed by a
   server-side session.

The origin check remains useful: it rejects ordinary cross-origin browser requests and a
cross-origin WebSocket handshake before either of the other checks runs.

## Operator authentication

### Credential

One operator, one bearer token. No username, no account record.

- **Format:** 32 random bytes from `crypto.randomBytes`, encoded as base64url (43
  characters). The token is opaque; only its SHA-256 digest is compared, in constant time.
- **Source precedence:** `APS_AUTH_TOKEN` when set and non-blank; otherwise
  `<dataDir>/auth-token`.
- **First start:** if neither exists, generate the token, write it atomically with mode
  `0600`, and print only the path. Never print the token itself.
- **Existing file:** trim surrounding whitespace; require 16 to 512 visible ASCII
  characters with no internal whitespace. An empty, short, or malformed file fails startup
  instead of being silently replaced.
- **Environment token:** same length rule. `APS_AUTH_TOKEN` is convenient for containers
  and tests; the file is preferred for a long-lived host because it is not visible in the
  process environment.
- **Rotation:** replace the file or `APS_AUTH_TOKEN` and restart. Each session stores the
  SHA-256 fingerprint of the token that created it; a new fingerprint invalidates every
  old session on its next request. The old rows are pruned normally.
- **Never** put the token in a URL, query string, command-line argument, log line, error
  message, or committed file.

The token file is readable by the same OS user and root, like the database and the
terminal socket. That is the trust boundary; a same-user process is already inside it.

### Login and sessions

| Method | Path | Auth | Success | Failure |
| --- | --- | --- | --- | --- |
| `POST` | `/api/auth/login` | public | `204` and `Set-Cookie` | `400 invalid_request`, `401 invalid_token`, `429 too_many_attempts` |
| `GET` | `/api/auth/status` | public | `200 { "authenticated": boolean }` | — |
| `POST` | `/api/auth/logout` | public, idempotent | `204` and an expired cookie | — |

`POST /api/auth/login` accepts JSON `{ "token": "..." }`, with a bounded string field.
A non-object, missing, or over-long token is `400 { "error": "invalid_request" }`. A
well-formed but wrong token is `401 { "error": "invalid_token" }`. After five failures in
60 seconds the endpoint returns `429 { "error": "too_many_attempts" }` with
`Retry-After: 60`; a success resets the counter. The counter is global to the process
(there is one operator), so a spoofed forwarded address cannot bypass it. It is not a
permanent lockout and it resets on restart.

`POST /api/auth/logout` is public because it only expires the caller's own cookie. It
still passes the `Host` and Origin checks. It is idempotent: with no session it returns
`204` and clears the cookie. It never reveals whether a session existed.

`GET /api/auth/status` is the SPA's startup probe. It returns `{ "authenticated": true }`
only when the cookie maps to a live session; otherwise `false`, with `200` either way. It
does not enumerate sessions or tokens.

#### Cookie

| Attribute | Value |
| --- | --- |
| Name | `aps_session` |
| Value | 32 random bytes, base64url |
| `HttpOnly` | yes |
| `Secure` | yes when the effective request scheme is `https` |
| `SameSite` | `Strict` |
| `Path` | `/` |
| `Domain` | none (host-only) |
| `Max-Age` | `2592000` (30 days) |

The plain name is deliberate: direct loopback development is plain `http`, where a
`__Host-` cookie would be rejected. The `Secure` flag appears only when
`request.protocol` is `https`, which depends on the loopback-only `trustProxy` setting
described below. The cookie carries no token and no signed payload; it is an opaque
session id.

#### Session table

`auth_sessions` lives in the main SQLite database:

```sql
CREATE TABLE IF NOT EXISTS auth_sessions (
  id                TEXT PRIMARY KEY,              -- sha256(session id), hex
  token_fingerprint TEXT NOT NULL,                 -- sha256(operator token), hex
  created_at        INTEGER NOT NULL,              -- Unix ms
  expires_at        INTEGER NOT NULL,              -- Unix ms
  last_used_at      INTEGER NOT NULL,              -- Unix ms
  revoked_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
```

- The raw session id exists only in the cookie; the database holds its SHA-256 digest, so
  a database read does not yield a usable cookie.
- Expiry is absolute: 30 days after creation. There is no sliding refresh. A session
  stops working at `expires_at` even if it is active.
- `last_used_at` is observability only, updated at most once per hour to avoid a write on
  every request.
- Logout sets `revoked_at`; authentication requires `revoked_at IS NULL AND expires_at >
  now`. Expired and revoked rows are pruned at startup and on login.
- Login always creates a new id (no session fixation) and a new `Set-Cookie`.
- Token rotation invalidates a session because `token_fingerprint` no longer matches.

### HTTP and WebSocket guard

Evaluation order for every request:

1. **Host allowlist** (all routes, including `/health` and the SPA).
2. **Same-origin** (`/api/*` and `/ws*`), unchanged from today.
3. **Authentication** (`/api/*` and `/ws*`, except the three `/api/auth/*` routes below).

Public surfaces:

- `/health`, `/`, `/assets/*`, and the SPA fallback, so the login page and liveness
  probes work.
- `POST /api/auth/login`, `GET /api/auth/status`, `POST /api/auth/logout`.

Everything else under `/api/*` requires a live session **or** a valid
`Authorization: Bearer <token>` from a non-browser client. Every `/ws*` upgrade requires
the host-only cookie; a bearer header does not authenticate a WebSocket. `/api/docs` and
the documentation assets are protected like the rest of the API.

- API failure: `401 { "error": "unauthorized", "message": "authentication required" }`
  with `Cache-Control: no-store`.
- WebSocket failure: the same `401` at the HTTP handshake, before any connection or PTY
  work. No socket is created, `terminal.attach` never runs, and nothing is written.
- The browser WebSocket API cannot set an `Authorization` header, so the host-only
  cookie is the WebSocket credential. A token in the query string is not accepted; it
  leaks into proxy logs and browser history.

`APS_AUTH=off` is a loopback-only escape hatch for local tests and automation. It prints a
loud warning and skips step 3; the `Host` and Origin checks still run. The flag accepts
`on`/`1`/`true` (the default) and `off`/`0`/`false`; any other value fails startup. It
**refuses to start** when the bind is non-loopback or `APS_ALLOW_REMOTE_BIND=1` is set,
because that is the insecure combination the rest of this model exists to prevent. Production deployments
leave auth on. The server constructor takes an explicit auth service; unit tests pass an
explicit disabled service, so a missing dependency cannot silently disable auth.

### CSRF

The session cookie is `SameSite=Strict` and host-only, and every `/api/*` request already
passes the same-origin guard. A cross-site form, fetch, or WebSocket handshake therefore
does not carry the session, and a request with a foreign `Origin` is rejected before the
handler. A separate CSRF token would add a second mechanism for the same browser-origin
boundary, so it is not part of this design.

Login CSRF is not meaningful with one operator and one token: an attacker cannot log the
victim into an attacker-controlled account without knowing the token, and the login route
is also protected by the `Host` and Origin checks. The login response is `no-store`.

### Proxy and TLS

- Fastify `trustProxy` is limited to loopback (`127.0.0.1`, `::1`). A non-loopback peer
  cannot supply `X-Forwarded-Proto` or `X-Forwarded-For` and have it trusted.
- `request.protocol` decides the cookie's `Secure` flag. Tailscale Serve terminates TLS
  and forwards `X-Forwarded-Proto: https` over loopback, so the production cookie is
  `Secure`.
- `Host` identity is **always** the raw `Host` header. `X-Forwarded-Host` and `Forwarded`
  are ignored, because a proxy that rewrites the name must configure the allowlist for the
  name the brain actually sees.
- A reverse proxy that terminates TLS but does not set `X-Forwarded-Proto` still works,
  but the cookie is issued without `Secure`. Fix the proxy header rather than weakening
  the cookie.

## Host allowlist

The allowlist is an exact name boundary. It makes a rebound page's `Host` fail closed and
turns a misconfigured tunnel into a clear `403` instead of a half-working SPA.

### Configuration

`APS_ALLOWED_HOSTS` / `SBOX_ALLOWED_HOSTS` is a comma-separated list of `host` or
`host:port` entries. `APS_*` wins over `SBOX_*`. Blank is treated as unset.

Entries are additive to a derived default set:

| Source | Adds |
| --- | --- |
| Built-in | `localhost`, `127.0.0.1`, `::1` (canonical IPv6) |
| `APS_HOST` | the concrete bind host, unless it is `0.0.0.0` or `::` |
| `APS_ALLOWED_ORIGINS` | each configured origin's hostname |
| `APS_ALLOWED_HOSTS` | the explicit entries |

The default set cannot be removed. Loopback is always trusted, and an existing
`APS_ALLOWED_ORIGINS` deployment keeps working without adding a second list. `APS_HOST`
that is a wildcard bind does not add itself; the operator must list the address clients
actually use.

Parsing rules:

- Trim, lowercase, and strip one trailing dot.
- Accept a bare hostname, `host:port`, `[IPv6]`, or `[IPv6]:port`.
- Normalize IPv6 by removing brackets and compressing to the canonical form, so `[::1]`,
  `0:0:0:0:0:0:0:1`, and `::1` compare equal.
- A port is an integer from 1 to 65535; normalize leading zeros.
- Duplicate entries collapse.
- Reject wildcards (`*`, `*.example`), schemes (`https://`), paths, queries, fragments,
  credentials (`user@`), and internal whitespace. A bad entry fails startup with an error
  naming `APS_ALLOWED_HOSTS` and the offending value.
- IPv6 with a port must be bracketed; an unbracketed multi-colon value is a bare IPv6
  hostname.

A bare entry matches any port. A `host:port` entry matches only that port, and a request
`Host` that carries no port matches only a bare entry; there is no scheme-based 80/443
default in this check. That is why the Tailscale recommendation is a bare MagicDNS name:
it covers both `443` and `:8443`.

### Matching

1. Read the raw `Host` header. Missing, blank, or unparsable means deny.
2. Normalize the hostname and port with the same rules as the entries.
3. Compare exact hostnames. An entry without a port matches any port; an entry with a
   port must equal the request's port.
4. Otherwise deny. There is no DNS lookup, no suffix match, and no subdomain wildcard.

| Request `Host` | Entry | Match |
| --- | --- | --- |
| `127.0.0.1:7391` | `127.0.0.1` | yes |
| `[::1]:7391` | `::1` | yes |
| `name.ts.net:8443` | `name.ts.net` | yes |
| `name.ts.net:8443` | `name.ts.net:443` | no |
| `EXAMPLE.com.` | `example.com` | yes |
| `127.0.0.1.evil.com` | `127.0.0.1` | no |
| `evil.example` | not listed | no |
| missing | any | no |

Exact matching is deliberate. A suffix rule would let `127.0.0.1.evil.com` match
`127.0.0.1`, and a wildcard for a tunnel provider's shared domain would let any tenant's
name through.

### Failure behavior

- A denied request returns
  `403 { "error": "forbidden_host", "message": "host not allowed" }`.
- The rejection happens in the `onRequest` hook, before routing, body parsing, or any PTY
  work. A `/ws*` upgrade is rejected at the handshake.
- The server writes one `console.warn` with the method, path without query, and the
  `Host` value escaped for log safety. It does not use the no-op Fastify logger and does
  not write to the error-only sink; a 4xx rejection is not an error-log event.
- The Host check runs before the Origin check. A rebound request gets
  `forbidden_host`, which is the honest reason, rather than `forbidden_origin`.

### Deployment shapes

| Shape | `Host` seen by the brain | `Origin` seen by the brain | Configuration |
| --- | --- | --- | --- |
| Direct loopback | `127.0.0.1:7391` | absent or same | defaults |
| Vite dev server | `127.0.0.1:7391` (proxy rewrites) | `http://127.0.0.1:5173` | defaults; loopback origin rule |
| Tailscale Serve | `name.ts.net` or `name.ts.net:8443` | same as `Host` | add `name.ts.net` to `APS_ALLOWED_HOSTS` |
| Host-rewriting proxy | `127.0.0.1:7391` | the public origin | defaults; `APS_ALLOWED_ORIGINS=https://public` |
| Non-loopback bind | the bind address or client-facing name | same as `Host` | `APS_ALLOW_REMOTE_BIND=1`; add the name |

Tailscale Serve preserves the incoming `Host`, so the public name must be listed. A proxy
that rewrites `Host` to `127.0.0.1:7391` needs no Host entry, but its public `Origin`
still needs `APS_ALLOWED_ORIGINS`. Health checks that use `127.0.0.1` keep working from the
defaults; a check that uses the public name must list it.

### Migration

The Host allowlist is a deliberate breaking change for a tunnel-only deployment that
currently relies on `Origin == Host`. After it lands:

1. Add the public MagicDNS name to `APS_ALLOWED_HOSTS`.
2. Restart the brain.
3. Verify the public URL loads and `curl -i -H 'Host: evil.example'` returns `403
   forbidden_host`.

Existing deployments that already set `APS_ALLOWED_ORIGINS` keep working because those
hostnames are derived into the defaults. Loopback, CI, and local scripts are unaffected.

There is no wildcard or disable switch. Removing `APS_ALLOWED_HOSTS` returns to the
derived defaults; a deployment that needs the old behaviour must revert the code.

## Clients

| Client | Credential | Failure behavior |
| --- | --- | --- |
| SPA | `aps_session` cookie, set by the login screen | A `401` returns to login; the token is never stored |
| Terminal WebSocket | the same cookie on the upgrade | `401` at the handshake; no reconnect loop |
| `aps` MCP proxy | `Authorization: Bearer <token>` from `APS_AUTH_TOKEN` or the token file | An actionable `isError`, never empty data |
| `scripts/e2e.mjs`, smoke probes | the header for HTTP; a login request for browser contexts | A clear failure naming the missing credential |
| `migrate-paths`, health checks | none for `/health`; the header for any API | `/health` stays public |

The MCP proxy and script rows are built. When no token exists, the proxy makes one
unauthenticated attempt so a pre-auth brain keeps working; a `401` from that attempt
surfaces the actionable missing-token error. The SPA and terminal rows describe the
design until the SPA login slice lands; the browser proof scripts already log in through
the API.

The agent child does not receive the operator token in its own environment. The bundled
`aps` MCP server needs it, so the harness config injects it into that child only. An agent
that can read its own MCP config can read the token; the agent is semi-trusted and already
acts on the repository. A per-agent scoped token is a possible future refinement, not part
of this design.

The SPA probes `GET /api/auth/status` before rendering the operator shell. The login
screen posts the token once, receives the cookie, and keeps nothing in `localStorage` or
`sessionStorage`. A `401` from any API call, including a streaming request, clears the
in-memory view and returns to login without retrying; the attempted route stays in the
URL. The sidebar has a visible **Log out** action. The terminal WebSocket uses the same
cookie (never a token in the URL), and a rejected upgrade stops the reconnect loop
instead of backing off forever. The login page itself is public so it can load before a
session exists; it does not fetch board data.

## Rollout

The MCP proxy and proof/operator scripts are already prepared for this rollout; the
server core, SPA login, and Host-allowlist steps below take effect as those slices land.

### First upgrade

1. Start the new brain. It generates `<dataDir>/auth-token` with mode `0600` and prints
   the path, not the value.
2. Read the token from that file on the host.
3. Open the brain URL, paste the token into the login screen, and keep the session for up
   to 30 days.
4. `/health` remains public for the service manager and probes. Every API and socket call
   without a session now returns `401`.

Tailscale users also add the public name:

```ini
# systemctl --user edit agent-process-segments.service
[Service]
Environment=APS_ALLOWED_HOSTS=myhost.tailnet-xxxx.ts.net
```

A bare name covers `443` and `:8443`. Do not put the token in the unit file; the generated
file is the normal source.

### Rotation and rollback

- **Rotate:** replace the token file (or `APS_AUTH_TOKEN`) and restart. Every session is
  invalid on its next request; log in again.
- **Revoke one session:** there is no per-session UI in this design; rotate the token to
  revoke all sessions, or delete the session row directly while the brain is stopped.
- **Rollback auth:** `APS_AUTH=off` is allowed only on a loopback bind and prints a
  warning. It is refused with `APS_ALLOW_REMOTE_BIND=1` or a non-loopback host. Rolling
  back the Host allowlist means reverting the code; removing the env only returns to the
  defaults.
- **Lost token:** stop the brain, remove `<dataDir>/auth-token`, start it again, and read
  the new file. Existing sessions are invalid.

## Testing

The implementation requests add:

- **Unit:** token generation and file mode, constant-time compare, fingerprint rotation;
  session create/validate/expire/revoke/prune; cookie parse/serialize and attribute
  selection; host parse/normalize/match; config defaults, additive merge, aliases, and
  malformed-entry failures.
- **Route:** login `204`/`400`/`401`/`429`, status, logout, guard exemptions, `/api/*`
  `401` without a cookie and normal behavior with one, `/ws/terminal` `401` before attach,
  `/health` public.
- **Host:** default and configured hosts pass; a foreign/missing Host gets `403
  forbidden_host`; the rebinding shape gets `forbidden_host`; `/ws/terminal` rejects at
  the handshake; `/health` and the SPA are covered; lookalikes and port mismatches fail.
- **Clients:** token env/file precedence, missing-token errors, the MCP `401` file
  refresh, MCP-child injection and agent-env scrub, HTTP bearer headers, browser login
  cookies, and the cookie-bearing terminal WebSocket.
- **Regression:** the existing origin tests, terminal attach/close/replay tests, and the
  full suite stay green.
- **Docs:** the Help page, manifest, and doc-link gates.

Tests must not wait on wall-clock timers; await an observable condition or use fake
timers, as the repository conventions require.

## Implementation plan

| Order | Slice | What it adds | Depends on |
| --- | --- | --- | --- |
| 1 | Host allowlist (`07dcfdbd-c721-4676-8cbd-7807c1b7bb91`) | `APS_ALLOWED_HOSTS`, matcher, `onRequest` guard, tests | this design |
| 2 | Server auth core (`9475f659-c77a-4e5a-8856-5bf18d1c3b26`) | token, `auth_sessions`, endpoints, HTTP/WS guard, tests | this design |
| 3 | SPA login (`432e1f72-e113-4829-89f8-470fc458aea7`) | login screen, logout, 401 handling, terminal reconnect | slice 2 |
| 4 | Clients (`0ced2953-1edf-41f3-9612-ea3c6304a499`) | `aps` MCP and script credentials | slice 2 |

Slices 2 and 3 are built; slice 4 and the Host allowlist remain. Slice 3 consumes the
server contract in slice 2 and must merge after it. Each slice updates
`docs/02-status.md`, this page's status line, and the deployment runbook for the behavior
it turns on.

## Residual risks

- A same-user process, root, or a compromised agent shell can read the token file and act
  as the operator. The OS user boundary is the outer control.
- XSS on the brain origin, or a malicious browser extension, can act inside an
  authenticated session. `HttpOnly` protects the cookie value but not the session.
- The agent can read the operator token from its MCP child config. Scoped per-agent
  tokens are out of scope.
- A global login throttle can be abused for a short availability hit. It is a 60-second
  window, not a permanent lockout.
- The Host allowlist depends on the proxy forwarding the true `Host`. A proxy that
  rewrites it must be configured with the rewritten name, and `X-Forwarded-Host` is not
  trusted.
- `/health` and the static SPA are public. They expose liveness and the client bundle,
  not board data.
- If the token leaks, the attacker has full operator control until rotation. TLS at the
  tunnel and rotation are the mitigations.
- This design does not protect against a compromised tunnel or SSO that also has network
  access to loopback; the token is the second factor there, not a complete boundary.

## Related decisions

- D151 records the decision and cost for this model.
- D29 records the terminal's direct-PTY trade-off and now points here for the auth story.
