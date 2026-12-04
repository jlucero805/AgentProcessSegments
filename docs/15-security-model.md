# Security model

**Status:** built. The orchestration layer does **not** authenticate operators. Each agent
harness (Claude Code, OpenCode) owns its provider credentials, and the tunnel or reverse
proxy in front of the loopback port is the audience gate. The brain keeps two independent
network checks: an exact `Host` allowlist and a same-origin guard. `docs/02-status.md` is
the built versus not-built authority, and D160 records why authentication was removed.

## Today's boundary

- `APS_HOST` defaults to `127.0.0.1`; a non-loopback bind is refused at startup unless
  `APS_ALLOW_REMOTE_BIND=1` is set. There is no in-process login, token, or session.
- Every request's raw `Host` must match an exact allowlist, checked before routing
  (including `/health` and the SPA). Unknown names get `403 forbidden_host`. Loopback,
  the concrete bind host, and `APS_ALLOWED_ORIGINS` hostnames are trusted by default;
  `APS_ALLOWED_HOSTS` adds more.
- Every `/api/*` request and `/ws*` upgrade with a foreign browser `Origin` is rejected
  with `403 forbidden_origin` before routing. A missing `Origin` is treated as a
  non-browser client and allowed. `APS_ALLOWED_ORIGINS` adds exact public origins for a
  reverse proxy that rewrites `Host`.
- The origin check compares the request `Host` with the `Origin` hostname. The exact
  `Host` allowlist runs first, so a page at `evil.example` that resolves to `127.0.0.1`
  and presents `Origin: http://evil.example` with `Host: evil.example` fails
  `forbidden_host` instead of passing on the agreeing pair.
- `/health`, `/`, `/assets/*`, the SPA fallback, and every `/api/*` route are reachable
  without a credential. The tunnel/SSO, not this process, decides who may reach the port.

## Goals and non-goals

### Goals

- Keep a local-first, single-operator brain with no login service or account model.
- Reject a request whose `Host` is not an explicitly allowed name.
- Reject an ordinary cross-origin browser request or WebSocket handshake.
- Preserve loopback development, the bundled `aps` MCP proxy, smoke/e2e scripts, and the
  existing terminal/session contracts.
- Leave provider and harness authentication to the harness CLIs and their own configs.
- Ship without a new runtime dependency.

### Non-goals

- In-process operator tokens, password login, sessions, cookies, or logout.
- Multi-user accounts, roles, per-request authorization, or an audit log per user.
- OIDC, SAML, SSO, or a hosted identity provider inside the brain.
- Per-integration API keys or scopes.
- TLS termination inside the brain. The tunnel terminates TLS.

## Why authentication is delegated

The brain spawns harness CLIs that already hold provider credentials. It does not proxy
provider traffic and cannot mint or validate those credentials. A second in-process
operator credential therefore duplicated a gate without protecting the assets that matter
(provider keys and the harness account): anyone who could reach the loopback port as the
service user could also read that credential. The durable boundary is the OS user, the
loopback bind, and the authenticated tunnel/SSO in front of it. D160 removes the duplicate
mechanism; D151 recorded the earlier design and is superseded.

## Threat model

| Attacker | What they can try | Layer that stops it |
| --- | --- | --- |
| Internet without the tunnel | Connect to the public name | The tunnel/SSO and the loopback bind |
| Misconfigured tunnel or SSO | Reach `/` or `/api` anonymously | The tunnel/SSO is the gate; the Host allowlist rejects unknown names |
| DNS-rebinding page | Make its own name resolve to loopback, then call the API | Exact `Host` allowlist |
| Cross-origin page | Send a request to the brain's real host | Origin check |
| Malicious local process | Call loopback directly | Same-OS-user boundary |
| Another user on a shared host | Connect to loopback | OS file permissions and the loopback bind |
| Malicious browser extension | Act inside the page | Not preventable here; the tunnel/SSO is the outer control |
| CSRF | Submit a state-changing request from another site | Same-origin Origin check |

### Why same-origin alone is not enough

The existing check answers "did this browser page come from the same hostname as the
request?" A rebound page makes both answers `evil.example`. It does not prove the
hostname belongs to the brain. The `Host` allowlist closes that gap: a name the operator
did not configure is rejected before routing.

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
relies on `Origin == Host`. After it lands:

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
| SPA | none | The shell renders directly; there is no login gate |
| Terminal WebSocket | none | The Host and Origin checks still run at the handshake |
| `aps` MCP proxy | none | Calls the loopback brain directly |
| `scripts/e2e.mjs`, smoke probes | none | Calls the loopback brain directly |
| `migrate-paths`, health checks | none | `/health` stays public |

The agent child receives no operator credential because none exists. Provider credentials
come from the harness CLI's own configuration and environment, which the brain does not
proxy or store.

## Residual risks

- A same-user process, root, or a compromised agent shell can call the loopback port. The
  OS user boundary is the outer control.
- XSS on the brain origin can act in the page. The tunnel/SSO and the Host boundary limit
  who can load that origin.
- A compromised tunnel or SSO that also has network access to loopback is inside the
  boundary; there is no second in-process factor.
- The Host allowlist depends on the proxy forwarding the true `Host`. A proxy that
  rewrites it must be configured with the rewritten name, and `X-Forwarded-Host` is not
  trusted.
- `/health`, the static SPA, and the API are public to anyone who can reach the port;
  bind to loopback and keep the authenticated tunnel in front of it.

## Related decisions

- D160 removes the operator authentication mechanism and records the delegation.
- D151 records the earlier operator-auth design and is superseded by D160.
- D29 records the terminal's direct-PTY trade-off and now points here for the auth story.
