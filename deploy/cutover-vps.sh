#!/usr/bin/env bash
# Cut a live, self-hosted Agent Process Segments brain over from the legacy
# Sandbox Harness unit, clone, and paths to the APS names.
#
# The script is intentionally conservative: it refuses to move when both the old
# and new locations exist, it never overwrites a destination, and it keeps a
# rollback copy of the systemd unit and drop-ins. Running it from inside the
# brain unit requires --detach, because stopping that unit kills its cgroup.
#
# Usage:
#   deploy/cutover-vps.sh --dry-run
#   deploy/cutover-vps.sh --detach --request-id <request-id>
#
# Run --help for every option.

set -Eeuo pipefail

ORIGINAL_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

HOME_ARG="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"
OLD_CLONE=""
NEW_CLONE=""
REQUEST_ID=""
WAIT_SECONDS=1800
DRY_RUN=0
DETACH=0
ALLOW_BUSY=0
INTERNAL_RUN=0
RUN_DIR_ARG=""
KEEP_RUNS=10
KEEP_DAYS=30
NO_PRUNE=0

ROLLED_BACK=0

DATA_DIR=""
AUTH_DATA_DIR=""
AUTH_HEADER_DIR=""
AUTH_HEADER_FILE=""
AUTH_STATUS_BODY=""
AUTH_ENV_FILE=""
AUTH_WORK_DIR=""
AUTH_TOKEN=""
AUTH_TOKEN_SOURCE=""
AUTH_TOKEN_PATH=""
AUTH_MODE=""

OLD_UNIT="sandbox-harness"
NEW_UNIT="agent-process-segments"
TERMINAL_UNIT="agent-process-segments-terminal"
TERMINAL_UNIT_REL="deploy/${TERMINAL_UNIT}.service"
DEFAULT_BRANCH="main"

TERMINAL_ENABLED=1
TERMINAL_DAEMON=1
TERMINAL_SOCKET=""
TERMINAL_CWD=""
TERMINAL_UNIT_PATH=""
TERMINAL_UNIT_ACTION=""
TERMINAL_UNIT_REASON=""
TERMINAL_UNIT_ACTIVE=0
TERMINAL_UNIT_EXISTED=0
TERMINAL_UNIT_INSTALLED=0
TERMINAL_UNIT_STARTED=0
TERMINAL_UNIT_BACKUP=""

usage() {
  cat <<'EOF'
Usage: deploy/cutover-vps.sh [options]

Moves a live Sandbox Harness install to the Agent Process Segments unit and
paths. Run --dry-run first. Use --detach when the caller is inside the live
brain unit; the detached run survives the unit stop.

Options:
  --dry-run             Print the plan and change nothing.
  --detach              Copy this script to a stable run directory and launch it
                        in a transient systemd user unit. Required from inside
                        the brain service.
  --request-id ID       Request to associate with the cutover. It is used to
                        confirm the request exists; the script drains all
                        working turns, not only this one.
  --home DIR            Home directory that owns the clone and XDG paths.
  --old-clone DIR       Legacy clone directory. Defaults to ~/AgentProcessSegments
                        when it exists, otherwise ~/sandbox-harness.
  --new-clone DIR       New clone directory. Defaults to ~/agent-process-segments.
  --wait-seconds N      Maximum seconds to wait for active turns to drain
                        (default 1800). Zero means fail immediately if busy.
  --allow-busy          Do not wait for active turns. This kills in-flight work;
                        use only when the operator accepts that.
  --keep-runs N         Keep the N newest cutover run directories (default 10).
  --keep-days D         Keep run directories modified within D days (default 30).
                        Zero disables the age rule.
  --no-prune            Do not prune older run directories before or after the
                        cutover. Use this when you schedule `npm run prune:cutover`
                        yourself.
  --help                Show this help.

A real cutover prunes older run directories under ~/.aps-cutover/runs before it
starts and after it writes a terminal state, keeping the current run and the
`latest` target. Use --keep-runs/--keep-days to tune it or --no-prune to opt out.

On the default layout the cutover also installs, enables, and starts the terminal
daemon unit when the target tree includes it. It never restarts or stops a daemon
that was already active, and a terminal-only failure warns without failing the
cutover. Non-default clone, data, socket, or terminal settings keep the manual
drop-in path.

The run writes ~/.aps-cutover/runs/<UTC>/ with cutover.log, before.json,
after.json, config-before.json, state, and a backup of the old systemd unit.
EOF
}

log() {
  local line
  line="$(date -u +%FT%TZ) $*"
  printf '%s\n' "$line"
  if [[ -n "${RUN_DIR:-}" && -d "$RUN_DIR" ]]; then
    printf '%s\n' "$line" >>"$RUN_DIR/cutover.log"
  fi
}

die() {
  log "ERROR: $*"
  return 1
}

write_state() {
  if [[ -n "${RUN_DIR:-}" && -d "$RUN_DIR" ]]; then
    printf '%s\n' "$1" >"$RUN_DIR/state"
  fi
}

pruner_path() {
  local clone
  if [[ -n "${NEW_CLONE:-}" && -d "${NEW_CLONE:-}" ]]; then
    clone="$NEW_CLONE"
  else
    clone="$OLD_CLONE"
  fi
  printf '%s' "$clone/scripts/prune-cutover-runs.mjs"
}

check_pruner() {
  local pruner
  pruner="$(pruner_path)"
  if [[ ! -f "$pruner" ]]; then
    printf 'cutover pruner not found: %s; pull the clone or pass --no-prune\n' "$pruner" >&2
    log "ERROR: cutover pruner not found: $pruner; pull the clone or pass --no-prune"
    return 1
  fi
  printf '%s' "$pruner"
}

point_latest() {
  [[ -n "${RUN_DIR:-}" && -d "$RUN_DIR" ]] || return 0
  (umask 077; mkdir -p "$RUN_ROOT") || {
    log "WARNING: could not create $RUN_ROOT; leaving $RUN_ROOT/latest unchanged"
    return 1
  }
  ln -sfn "$RUN_DIR" "$RUN_ROOT/latest" || {
    log "WARNING: could not point $RUN_ROOT/latest at $RUN_DIR"
    return 1
  }
  return 0
}

post_run_prune() {
  local phase="$1"
  [[ -n "${RUN_DIR:-}" && -d "$RUN_DIR" ]] || return 0
  point_latest || return 0
  if [[ "$NO_PRUNE" -eq 1 ]]; then
    log "pruning skipped (--no-prune)"
    return 0
  fi
  local pruner
  pruner="$(pruner_path)"
  if [[ ! -f "$pruner" ]]; then
    log "WARNING: cutover pruner not found: $pruner; skipping post-$phase prune"
    return 0
  fi
  local output status
  if output="$(node "$pruner" --root "$RUN_ROOT" --keep-runs "$KEEP_RUNS" --keep-days "$KEEP_DAYS" 2>&1)"; then
    status=0
  else
    status=$?
  fi
  log "prune $phase (--keep-runs $KEEP_RUNS --keep-days $KEEP_DAYS)"
  if [[ -n "$output" ]]; then
    printf '%s\n' "$output" >>"$RUN_DIR/cutover.log"
    printf '%s\n' "$output"
  fi
  if (( status != 0 )); then
    log "WARNING: prune $phase failed (exit $status); older run directories may remain"
  fi
  return 0
}

pre_launch_prune() {
  local buffer="$1"
  if [[ "$NO_PRUNE" -eq 1 ]]; then
    return 0
  fi
  local pruner output status
  pruner="$(check_pruner)" || exit 2
  if output="$(node "$pruner" --root "$RUN_ROOT" --keep-runs "$KEEP_RUNS" --keep-days "$KEEP_DAYS" 2>&1)"; then
    status=0
  else
    status=$?
  fi
  printf '%s\n' "$output" >"$buffer"
  if (( status != 0 )); then
    printf 'WARNING: prune before launch failed (exit %d)\n' "$status" >>"$buffer"
  fi
  return 0
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

normalize_path() {
  realpath -m "$1"
}

# Create (or tighten) a run directory that holds the evidence and rollback backup.
# A missing ancestor chain is created owner-only; an existing ancestor is left alone.
prepare_run_dir() {
  local dir="$1"
  (umask 077; mkdir -p "$dir")
  chmod 700 "$dir"
}

# Warn (never fail, never chmod) when the shared cutover root already exists with
# a mode other than 0700. A symlinked root is reported as-is, not followed.
warn_if_cutover_root_permissive() {
  local root="$HOME/.aps-cutover" mode
  if [[ -L "$root" ]]; then
    log "WARNING: $root is a symlink; not following it or changing its mode. The repair commands do not chmod a symlinked root, so tighten the target yourself."
    return 0
  fi
  [[ -d "$root" ]] || return 0
  if ! mode="$(stat -c '%a' "$root" 2>/dev/null)"; then
    log "WARNING: could not read the mode of $root; skipping the permission check."
    return 0
  fi
  [[ "$mode" == "700" ]] && return 0
  log "WARNING: $root is mode $mode, expected 700; run 'npm run repair:runs -- --apply' (or 'npm run repair:upgrades -- --apply') to tighten it. This run leaves it unchanged."
  return 0
}

unit_active() {
  [[ "$(systemctl --user is-active "$1" 2>/dev/null || true)" == "active" ]]
}

unit_loaded() {
  systemctl --user show "$1" -p LoadState --value 2>/dev/null | grep -qx loaded
}

default_data_dir() {
  if [[ -d "$HOME/.agent-process-segments" ]]; then
    printf '%s' "$HOME/.agent-process-segments"
  elif [[ -d "$HOME/.sandbox-harness" ]]; then
    printf '%s' "$HOME/.sandbox-harness"
  else
    printf '%s' "$HOME/.agent-process-segments"
  fi
}

trim_value() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

cleanup_api_auth() {
  if [[ -n "$AUTH_HEADER_FILE" ]]; then rm -f "$AUTH_HEADER_FILE"; fi
  if [[ -n "$AUTH_STATUS_BODY" ]]; then rm -f "$AUTH_STATUS_BODY"; fi
  if [[ -n "$AUTH_ENV_FILE" ]]; then rm -f "$AUTH_ENV_FILE"; fi
  if [[ -n "$AUTH_WORK_DIR" ]]; then
    rm -rf "$AUTH_WORK_DIR"
    AUTH_WORK_DIR=""
  fi
  return 0
}

auth_error() {
  printf 'ERROR: %s\n' "$*" >&2
  return 1
}

ensure_auth_dir() {
  if [[ -n "$AUTH_HEADER_DIR" ]]; then return 0; fi
  AUTH_HEADER_DIR="$WORK_DIR"
}

api_path_needs_auth() {
  local path="$1"
  [[ "$path" == "/api" || "$path" == /api/* ]]
}

resolve_api_token() {
  AUTH_TOKEN_PATH="${AUTH_DATA_DIR}/auth-token"
  local raw token
  raw="${APS_AUTH_TOKEN-}"
  token="$(trim_value "$raw")"
  if [[ -n "$token" ]]; then
    AUTH_TOKEN="$token"
    AUTH_TOKEN_SOURCE="env"
    return 0
  fi
  raw="${SBOX_AUTH_TOKEN-}"
  token="$(trim_value "$raw")"
  if [[ -n "$token" ]]; then
    AUTH_TOKEN="$token"
    AUTH_TOKEN_SOURCE="env"
    return 0
  fi
  [[ -f "$AUTH_TOKEN_PATH" ]] || return 1
  if ! raw="$(<"$AUTH_TOKEN_PATH")"; then
    auth_error "could not read auth token file $AUTH_TOKEN_PATH"
    return 1
  fi
  AUTH_TOKEN="$(trim_value "$raw")"
  AUTH_TOKEN_SOURCE="file"
  return 0
}

validate_api_token() {
  local source="$1" token="$2"
  if [[ "$token" =~ ^[!-~]{16,512}$ ]]; then return 0; fi
  if [[ "$source" == "env" ]]; then
    auth_error "invalid APS_AUTH_TOKEN/SBOX_AUTH_TOKEN: expected 16-512 visible ASCII characters with no whitespace"
  else
    auth_error "invalid auth token file $AUTH_TOKEN_PATH: expected 16-512 visible ASCII characters with no whitespace"
  fi
  return 1
}

write_api_header() {
  ensure_auth_dir
  AUTH_HEADER_FILE="$AUTH_HEADER_DIR/.api-auth-header"
  (umask 077; printf 'Authorization: Bearer %s\n' "$AUTH_TOKEN" >"$AUTH_HEADER_FILE")
  chmod 600 "$AUTH_HEADER_FILE"
}

detect_api_auth_mode() {
  if [[ -n "$AUTH_MODE" ]]; then return 0; fi
  ensure_auth_dir
  AUTH_STATUS_BODY="$AUTH_HEADER_DIR/.api-auth-status.json"
  local status
  status="$(curl -sS -o "$AUTH_STATUS_BODY" -w '%{http_code}' --max-time 10 \
    "$(api_url /api/auth/status)" 2>/dev/null || true)"
  case "$status" in
    200)
      if grep -q '"authenticated"[[:space:]]*:[[:space:]]*true' "$AUTH_STATUS_BODY"; then
        AUTH_MODE="off"
        return 0
      fi
      if grep -q '"authenticated"[[:space:]]*:[[:space:]]*false' "$AUTH_STATUS_BODY"; then
        AUTH_MODE="on"
        return 0
      fi
      auth_error "could not read authentication status from $(api_url /api/auth/status)"
      return 1
      ;;
    404)
      AUTH_MODE="none"
      return 0
      ;;
    *)
      auth_error "could not determine authentication state at $(api_url /api/auth/status) (HTTP ${status:-000})"
      return 1
      ;;
  esac
}

reset_api_auth() {
  if [[ -n "$AUTH_HEADER_FILE" ]]; then rm -f "$AUTH_HEADER_FILE"; fi
  AUTH_HEADER_FILE=""
  if [[ -n "$AUTH_STATUS_BODY" ]]; then rm -f "$AUTH_STATUS_BODY"; fi
  AUTH_STATUS_BODY=""
  AUTH_TOKEN=""
  AUTH_TOKEN_SOURCE=""
  AUTH_MODE=""
}

ensure_api_auth() {
  local path="$1"
  if ! api_path_needs_auth "$path"; then return 0; fi
  if [[ -n "$AUTH_HEADER_FILE" && -f "$AUTH_HEADER_FILE" ]]; then return 0; fi
  if resolve_api_token; then
    validate_api_token "$AUTH_TOKEN_SOURCE" "$AUTH_TOKEN" || return 1
    write_api_header
    return 0
  fi
  detect_api_auth_mode || return 1
  if [[ "$AUTH_MODE" == "on" ]]; then
    auth_error "authentication required: set APS_AUTH_TOKEN (or SBOX_AUTH_TOKEN) or create $AUTH_TOKEN_PATH"
    return 1
  fi
  return 0
}

api_url() {
  printf 'http://127.0.0.1:%s%s' "$PORT" "$1"
}

api_get() {
  local path="$1" args=() body_file status
  ensure_api_auth "$path" || return 1
  if api_path_needs_auth "$path" && [[ -n "$AUTH_HEADER_FILE" && -f "$AUTH_HEADER_FILE" ]]; then
    args=(-H "@$AUTH_HEADER_FILE")
  fi
  ensure_auth_dir
  body_file="$(mktemp "$AUTH_HEADER_DIR/.api-body.XXXXXX")" || return 1
  status="$(curl -sS -o "$body_file" -w '%{http_code}' --max-time 10 "${args[@]}" \
    "$(api_url "$path")" 2>/dev/null || true)"
  if [[ "$status" == "401" ]]; then
    auth_error "authentication failed (401) at $path: check APS_AUTH_TOKEN/SBOX_AUTH_TOKEN or $AUTH_TOKEN_PATH"
    rm -f "$body_file"
    return 1
  fi
  if [[ ! "$status" =~ ^2[0-9][0-9]$ ]]; then
    rm -f "$body_file"
    return 22
  fi
  cat "$body_file"
  rm -f "$body_file"
}

api_patch_config() {
  local args=(-X PATCH -H 'content-type: application/json') status
  ensure_api_auth /api/config || return 1
  if [[ -n "$AUTH_HEADER_FILE" && -f "$AUTH_HEADER_FILE" ]]; then
    args+=(-H "@$AUTH_HEADER_FILE")
  fi
  status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "${args[@]}" \
    -d "$1" "$(api_url /api/config)" 2>/dev/null || true)"
  if [[ "$status" == "401" ]]; then
    auth_error "authentication failed (401) at /api/config: check APS_AUTH_TOKEN/SBOX_AUTH_TOKEN or $AUTH_TOKEN_PATH"
    return 1
  fi
  [[ "$status" =~ ^2[0-9][0-9]$ ]] || return 22
}

json_get() {
  node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const parts = process.argv[2].split(".");
    let value = data;
    for (const part of parts) value = value == null ? undefined : value[part];
    if (value !== undefined) process.stdout.write(String(value));
  ' "$1" "$2"
}

json_equal_without_path() {
  node -e '
    const fs = require("node:fs");
    const util = require("node:util");
    const left = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const right = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    delete left.path;
    delete right.path;
    if (!util.isDeepStrictEqual(left, right)) {
      console.error("config trees differ");
      console.error("left:  " + JSON.stringify(left));
      console.error("right: " + JSON.stringify(right));
      process.exit(1);
    }
  ' "$1" "$2"
}

count_working() {
  api_get /api/requests | node -e '
    let body = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { body += chunk; });
    process.stdin.on("end", () => {
      const requests = JSON.parse(body);
      process.stdout.write(String(requests.filter((r) => r.agentStatus === "working").length));
    });
  '
}

sha() {
  sha256sum "$1" | awk '{print $1}'
}

request_dir_count() {
  if [[ -d "$1/requests" ]]; then
    find "$1/requests" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '
  else
    printf '0'
  fi
}

inspect_db() {
  local db="$1"
  local out="$2"
  local cwd="$3"
  (
    cd "$cwd"
    node - "$db" "$out" <<'NODE'
const fs = require('node:fs');
const Database = require('better-sqlite3');
const dbPath = process.argv[2];
const outPath = process.argv[3];
const tables = [
  'requests',
  'master_events',
  'cells',
  'kb_entries',
  'cell_summaries',
  'usage_events',
  'budget_alerts',
];
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const integrity = db.pragma('integrity_check', { simple: true });
const counts = {};
for (const table of tables) {
  try {
    counts[table] = db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
  } catch {
    // Older databases do not have every table; only compare what existed.
  }
}
const present = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((row) => row.name);
fs.writeFileSync(
  outPath,
  JSON.stringify({ path: dbPath, integrity, counts, tables: present }, null, 2),
);
db.close();
NODE
  )
}

compare_db_counts() {
  local before="$1"
  local after="$2"
  node -e '
    const fs = require("node:fs");
    const before = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const after = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    if (before.integrity !== "ok" || after.integrity !== "ok") {
      console.error(`integrity before=${before.integrity} after=${after.integrity}`);
      process.exit(1);
    }
    for (const [table, count] of Object.entries(before.counts)) {
      if (after.counts[table] !== count) {
        console.error(`table ${table}: before=${count} after=${after.counts[table] ?? "missing"}`);
        process.exit(1);
      }
    }
  ' "$before" "$after"
}

pair_label() {
  local label="$1" from="$2" to="$3"
  local have_from=0 have_to=0
  [[ -e "$from" ]] && have_from=1
  [[ -e "$to" ]] && have_to=1
  if [[ $have_from -eq 1 && $have_to -eq 1 ]]; then
    die "$label exists at both $from and $to; refusing to split state"
  fi
  if [[ $have_from -eq 0 && $have_to -eq 0 ]]; then
    die "$label exists at neither $from nor $to; not a complete legacy install"
  fi
  if [[ $have_from -eq 0 && $have_to -eq 1 ]]; then
    die "$label was already moved to $to while other legacy paths remain; inspect manually"
  fi
}

same_device() {
  local old="$1" new_parent="$2" label="$3"
  local old_dev new_dev
  old_dev="$(stat -c '%d' "$old")"
  new_dev="$(stat -c '%d' "$new_parent")"
  [[ "$old_dev" == "$new_dev" ]] || die "$label cannot be renamed across filesystems ($old_dev != $new_dev)"
}

collect_unit_env_for() {
  local unit="$1"
  local unit_file="$HOME/.config/systemd/user/$unit.service"
  local dropin_dir="$HOME/.config/systemd/user/$unit.service.d"
  local text=""
  if unit_loaded "$unit" || [[ -f "$unit_file" ]]; then
    text+="$(systemctl --user show "$unit" -p Environment --value 2>/dev/null || true)"$'\n'
  fi
  if [[ -f "$unit_file" ]]; then
    text+="$(cat "$unit_file")"$'\n'
  fi
  if [[ -d "$dropin_dir" ]]; then
    local file
    for file in "$dropin_dir"/*.conf; do
      [[ -f "$file" ]] && text+="$(cat "$file")"$'\n'
    done
  fi
  printf '%s' "$text"
}

collect_unit_env() {
  collect_unit_env_for "$OLD_UNIT"
}

detect_service_settings() {
  local text
  text="$(collect_unit_env)"
  text="$(printf '%s
' "$text" | sed 's/^[[:space:]]*#.*$//')"

  HARNESS_RAW="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_HARNESS=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  HARNESS_BIN_RAW="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_HARNESS_BIN=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  HARNESS_BIN_RAW="${HARNESS_BIN_RAW//%h/$HOME}"
  PORT="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_PORT=[0-9]+' | tail -1 | cut -d= -f2 || true)"
  PORT="${PORT:-7391}"
  HOST="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_HOST=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  HOST="${HOST:-127.0.0.1}"

  local data_dir_raw
  data_dir_raw="$(printf '%s\n' "$text" | grep -oE 'APS_DATA_DIR=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  if [[ -z "$data_dir_raw" ]]; then
    data_dir_raw="$(printf '%s\n' "$text" | grep -oE 'SBOX_DATA_DIR=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  fi
  data_dir_raw="${data_dir_raw//%h/$HOME}"
  if [[ -n "$data_dir_raw" ]]; then
    DATA_DIR="$(normalize_path "$data_dir_raw")"
  else
    DATA_DIR="$(normalize_path "$(default_data_dir)")"
  fi
  AUTH_DATA_DIR="$DATA_DIR"

  local harness="${HARNESS_RAW:-claude}"
  local bin="${HARNESS_BIN_RAW:-}"
  if [[ -z "$bin" ]]; then
    if [[ "$harness" == "claude" ]]; then
      bin="$(command -v claude || true)"
    else
      bin="$(command -v "$harness" || true)"
    fi
  fi
  if [[ -z "$bin" || ! -x "$bin" ]]; then
    die "harness '$harness' has no executable (set SBOX_HARNESS_BIN/APS_HARNESS_BIN or install it)"
  fi
  HARNESS="$harness"
  HARNESS_BIN="$bin"
}

# Read the terminal flags and paths from a unit. The tracked unit hardcodes the
# default layout, so a custom socket or cwd keeps the manual drop-in path.
detect_terminal_settings() {
  local unit="$1" text raw
  text="$(collect_unit_env_for "$unit")"
  text="$(printf '%s\n' "$text" | sed 's/^[[:space:]]*#.*$//')"

  TERMINAL_ENABLED=1
  raw="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_TERMINAL=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  [[ "$raw" == "0" ]] && TERMINAL_ENABLED=0

  TERMINAL_DAEMON=1
  raw="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_TERMINAL_DAEMON=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  [[ "$raw" == "0" ]] && TERMINAL_DAEMON=0

  raw="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_TERMINAL_SOCKET=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  raw="${raw//%h/$HOME}"
  if [[ -n "$raw" ]]; then
    TERMINAL_SOCKET="$(normalize_path "$raw")"
  else
    TERMINAL_SOCKET="$NEW_DATA/terminal.sock"
  fi

  raw="$(printf '%s\n' "$text" | grep -oE '(SBOX|APS)_TERMINAL_CWD=[^[:space:]]+' | tail -1 | cut -d= -f2- || true)"
  raw="${raw//%h/$HOME}"
  if [[ -n "$raw" ]]; then
    TERMINAL_CWD="$(normalize_path "$raw")"
  else
    TERMINAL_CWD="$NEW_CLONE"
  fi
}

terminal_unit_hint() {
  log "WARNING: install the terminal unit manually: mkdir -p \"$HOME/.config/systemd/user\" && cp \"$NEW_CLONE/$TERMINAL_UNIT_REL\" \"$HOME/.config/systemd/user/\" && systemctl --user daemon-reload && systemctl --user enable --now $TERMINAL_UNIT"
}

terminal_unit_skip_hint() {
  log "WARNING: install the terminal unit manually with a drop-in for this layout; see deploy/vps.md"
}

target_terminal_unit_exists() {
  [[ -f "$1/$TERMINAL_UNIT_REL" ]]
}

# The tracked unit hardcodes the default single-user layout. Installing it on a
# host with another clone, data directory, socket, or terminal mode would point
# the daemon at the wrong tree, so those hosts keep the manual drop-in path.
terminal_unit_guard() {
  local expected_clone expected_data expected_socket expected_cwd
  TERMINAL_UNIT_REASON=""
  if [[ "$TERMINAL_ENABLED" -eq 0 ]]; then
    TERMINAL_UNIT_REASON="the brain sets APS_TERMINAL=0"
    return 1
  fi
  if [[ "$TERMINAL_DAEMON" -eq 0 ]]; then
    TERMINAL_UNIT_REASON="the brain sets APS_TERMINAL_DAEMON=0"
    return 1
  fi

  expected_clone="$(normalize_path "$HOME/agent-process-segments")"
  expected_data="$(normalize_path "$HOME/.agent-process-segments")"
  expected_socket="$expected_data/terminal.sock"
  expected_cwd="$expected_clone"

  if [[ "$NEW_CLONE" != "$expected_clone" ]]; then
    TERMINAL_UNIT_REASON="the new clone is $NEW_CLONE; the tracked unit uses $expected_clone"
    return 1
  fi
  if [[ "$NEW_DATA" != "$expected_data" ]]; then
    TERMINAL_UNIT_REASON="the data directory is $NEW_DATA; the tracked unit uses $expected_data"
    return 1
  fi
  if [[ "$TERMINAL_SOCKET" != "$expected_socket" ]]; then
    TERMINAL_UNIT_REASON="the terminal socket is $TERMINAL_SOCKET; the tracked unit uses $expected_socket"
    return 1
  fi
  if [[ "$TERMINAL_CWD" != "$expected_cwd" ]]; then
    TERMINAL_UNIT_REASON="the terminal cwd is $TERMINAL_CWD; the tracked unit uses $expected_cwd"
    return 1
  fi
  return 0
}

classify_terminal_unit() {
  local source="$1"
  TERMINAL_UNIT_PATH="$HOME/.config/systemd/user/$TERMINAL_UNIT.service"
  TERMINAL_UNIT_ACTION=""
  TERMINAL_UNIT_REASON=""
  TERMINAL_UNIT_ACTIVE=0
  TERMINAL_UNIT_EXISTED=0
  if unit_active "$TERMINAL_UNIT"; then
    TERMINAL_UNIT_ACTIVE=1
  fi
  if [[ -f "$TERMINAL_UNIT_PATH" ]]; then
    TERMINAL_UNIT_EXISTED=1
  fi

  if ! target_terminal_unit_exists "$source"; then
    TERMINAL_UNIT_ACTION="absent"
    TERMINAL_UNIT_REASON="the target does not include $TERMINAL_UNIT_REL"
    return 0
  fi
  if ! terminal_unit_guard; then
    TERMINAL_UNIT_ACTION="skipped"
    return 0
  fi
  if [[ "$TERMINAL_UNIT_EXISTED" -eq 0 ]]; then
    TERMINAL_UNIT_ACTION="missing"
    return 0
  fi
  if cmp -s "$source/$TERMINAL_UNIT_REL" "$TERMINAL_UNIT_PATH"; then
    TERMINAL_UNIT_ACTION="current"
  else
    TERMINAL_UNIT_ACTION="changed"
  fi
}

plan_terminal_unit() {
  case "$TERMINAL_UNIT_ACTION" in
    missing)
      log "plan: terminal unit $TERMINAL_UNIT.service: install and enable (missing)"
      ;;
    changed)
      if [[ "$TERMINAL_UNIT_ACTIVE" -eq 1 ]]; then
        log "plan: terminal unit $TERMINAL_UNIT.service: reinstall and leave the active daemon running"
      else
        log "plan: terminal unit $TERMINAL_UNIT.service: reinstall and start (daemon inactive)"
      fi
      ;;
    current)
      if [[ "$TERMINAL_UNIT_ACTIVE" -eq 1 ]]; then
        log "plan: terminal unit $TERMINAL_UNIT.service: already current; leave the active daemon running"
      else
        log "plan: terminal unit $TERMINAL_UNIT.service: already current; daemon inactive, terminals stay unavailable"
      fi
      ;;
    skipped)
      log "plan: terminal unit $TERMINAL_UNIT.service: skipped ($TERMINAL_UNIT_REASON)"
      terminal_unit_skip_hint
      ;;
    absent)
      log "plan: terminal unit $TERMINAL_UNIT.service: not in target; no action"
      ;;
  esac
}

# Install or refresh the daemon unit. This is deliberately best-effort: a
# terminal-only problem must not fail the cutover. A daemon that was already
# active is never restarted, because that would kill its live shells.
install_terminal_unit() {
  local dest="$TERMINAL_UNIT_PATH"
  local src="$NEW_CLONE/$TERMINAL_UNIT_REL"
  local backup tmp
  TERMINAL_UNIT_BACKUP=""

  case "$TERMINAL_UNIT_ACTION" in
    current)
      if [[ "$TERMINAL_UNIT_ACTIVE" -eq 1 ]]; then
        log "terminal unit $TERMINAL_UNIT.service already current; leaving the active daemon running"
      else
        log "WARNING: terminal unit $TERMINAL_UNIT.service is current but inactive; terminals stay unavailable until it is started"
      fi
      return 0
      ;;
    skipped)
      log "WARNING: terminal unit $TERMINAL_UNIT.service skipped ($TERMINAL_UNIT_REASON)"
      terminal_unit_skip_hint
      return 0
      ;;
    absent|"")
      log "terminal unit $TERMINAL_UNIT.service skipped ($TERMINAL_UNIT_REASON)"
      return 0
      ;;
    missing|changed) ;;
    *) return 0 ;;
  esac

  if ! mkdir -p "$(dirname "$dest")"; then
    log "WARNING: could not create $(dirname "$dest")"
    terminal_unit_hint
    return 0
  fi
  if ! tmp="$(mktemp "$dest.XXXXXX")"; then
    log "WARNING: could not create a temporary unit file next to $dest"
    terminal_unit_hint
    return 0
  fi
  if ! cp "$src" "$tmp"; then
    rm -f "$tmp"
    log "WARNING: could not read $src"
    terminal_unit_hint
    return 0
  fi
  if ! chmod 0644 "$tmp"; then
    rm -f "$tmp"
    log "WARNING: could not set mode 0644 on the temporary terminal unit"
    terminal_unit_hint
    return 0
  fi

  if [[ "$TERMINAL_UNIT_EXISTED" -eq 1 && -n "$RUN_DIR" && -d "$RUN_DIR" ]]; then
    backup="$RUN_DIR/backup/systemd/$TERMINAL_UNIT.service.previous"
    if ! mkdir -p "$(dirname "$backup")"; then
      rm -f "$tmp"
      log "WARNING: could not create $(dirname "$backup")"
      terminal_unit_hint
      return 0
    fi
    if ! cp -p "$dest" "$backup"; then
      rm -f "$tmp"
      log "WARNING: could not back up $dest before replacing it"
      terminal_unit_hint
      return 0
    fi
    TERMINAL_UNIT_BACKUP="$backup"
  fi

  if ! mv -f "$tmp" "$dest"; then
    rm -f "$tmp"
    log "WARNING: could not install $dest"
    terminal_unit_hint
    return 0
  fi
  TERMINAL_UNIT_INSTALLED=1
  log "terminal unit installed: $dest"

  if systemctl --user daemon-reload; then
    log "terminal unit reloaded"
  else
    log "WARNING: systemctl --user daemon-reload failed after installing $TERMINAL_UNIT.service"
    terminal_unit_hint
  fi

  if systemctl --user enable --now "$TERMINAL_UNIT"; then
    if [[ "$TERMINAL_UNIT_ACTIVE" -eq 1 ]]; then
      log "terminal unit $TERMINAL_UNIT.service is enabled; the active daemon was left running and uses the previous unit until its next start"
    else
      TERMINAL_UNIT_STARTED=1
      log "terminal unit $TERMINAL_UNIT.service enabled and started"
    fi
  else
    log "WARNING: systemctl --user enable --now $TERMINAL_UNIT failed"
    terminal_unit_hint
  fi
}

# Rollback is best-effort. Only stop a daemon this run started; a pre-cutover
# daemon may own live shells.
restore_terminal_unit() {
  [[ "$TERMINAL_UNIT_INSTALLED" -eq 1 ]] || return 0
  local dest="$TERMINAL_UNIT_PATH"

  if [[ "$TERMINAL_UNIT_STARTED" -eq 1 ]]; then
    if systemctl --user stop "$TERMINAL_UNIT"; then
      log "stopped $TERMINAL_UNIT.service (started by this cutover)"
    else
      log "WARNING: could not stop $TERMINAL_UNIT.service after a failed cutover"
    fi
    TERMINAL_UNIT_STARTED=0
  fi

  if [[ -n "$TERMINAL_UNIT_BACKUP" && -f "$TERMINAL_UNIT_BACKUP" ]]; then
    if cp -p "$TERMINAL_UNIT_BACKUP" "$dest"; then
      log "restored the previous $TERMINAL_UNIT.service"
    else
      log "WARNING: could not restore $dest from $TERMINAL_UNIT_BACKUP"
    fi
    rm -f "$TERMINAL_UNIT_BACKUP"
  elif [[ "$TERMINAL_UNIT_EXISTED" -eq 0 ]]; then
    if rm -f "$dest"; then
      log "removed $TERMINAL_UNIT.service because this cutover installed it"
    else
      log "WARNING: could not remove $dest"
    fi
  else
    log "WARNING: no backup of $TERMINAL_UNIT.service; leaving the installed copy in place"
  fi

  if systemctl --user daemon-reload; then
    log "terminal unit reloaded after rollback"
  else
    log "WARNING: systemctl --user daemon-reload failed after restoring $TERMINAL_UNIT.service"
  fi
  TERMINAL_UNIT_INSTALLED=0
}

check_preflight() {
  require_cmd systemctl
  require_cmd curl
  require_cmd git
  require_cmd node
  require_cmd npm
  require_cmd sha256sum
  require_cmd cmp
  require_cmd find
  require_cmd stat

  systemctl --user show-environment >/dev/null 2>&1 || die "systemd user manager is not available"

  warn_if_cutover_root_permissive

  if [[ -n "${XDG_CONFIG_HOME:-}" && "$XDG_CONFIG_HOME" != "$HOME/.config" ]]; then
    die "XDG_CONFIG_HOME=$XDG_CONFIG_HOME is outside the supported layout"
  fi
  if [[ -n "${XDG_STATE_HOME:-}" && "$XDG_STATE_HOME" != "$HOME/.local/state" ]]; then
    die "XDG_STATE_HOME=$XDG_STATE_HOME is outside the supported layout"
  fi

  OLD_DATA="$HOME/.sandbox-harness"
  NEW_DATA="$HOME/.agent-process-segments"
  OLD_CONFIG_DIR="$HOME/.config/sandbox-harness"
  NEW_CONFIG_DIR="$HOME/.config/agent-process-segments"
  OLD_STATE_DIR="$HOME/.local/state/sandbox-harness"
  NEW_STATE_DIR="$HOME/.local/state/agent-process-segments"
  OLD_CONFIG="$OLD_CONFIG_DIR/config.json"
  NEW_CONFIG="$NEW_CONFIG_DIR/config.json"
  OLD_PROCESS="$OLD_CONFIG_DIR/process.json"
  NEW_PROCESS="$NEW_CONFIG_DIR/process.json"
  OLD_ERROR_LOG="$OLD_STATE_DIR/errors.log"
  NEW_ERROR_LOG="$NEW_STATE_DIR/errors.log"
  OLD_DB="$OLD_CLONE/sandbox-harness.sqlite"
  NEW_DB="$NEW_CLONE/agent-process-segments.sqlite"

  if [[ -e "$NEW_CLONE" && ! -e "$OLD_CLONE" ]]; then
    if [[ -e "$NEW_DATA" && -e "$NEW_CONFIG_DIR" && -e "$NEW_STATE_DIR" && -e "$NEW_DB" \
      && ! -e "$OLD_DATA" && ! -e "$OLD_CONFIG_DIR" && ! -e "$OLD_STATE_DIR" ]]; then
      ALREADY_MIGRATED=1
      detect_terminal_settings "$NEW_UNIT"
      classify_terminal_unit "$NEW_CLONE"
      return 0
    fi
    die "new clone exists but the migrated data/config/state/database set is incomplete"
  fi

  [[ -d "$OLD_CLONE" ]] || die "legacy clone not found: $OLD_CLONE"
  [[ ! -e "$NEW_CLONE" ]] || die "new clone already exists: $NEW_CLONE"
  git -C "$OLD_CLONE" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || die "legacy clone is not a git worktree: $OLD_CLONE"
  local branch dirty
  branch="$(git -C "$OLD_CLONE" symbolic-ref --short HEAD 2>/dev/null || true)"
  [[ "$branch" == "$DEFAULT_BRANCH" ]] || die "legacy clone is on '$branch', expected '$DEFAULT_BRANCH'"
  dirty="$(git -C "$OLD_CLONE" status --porcelain 2>/dev/null || true)"
  [[ -z "$dirty" ]] || die "legacy clone has local changes; commit or discard them first"

  [[ -f "$OLD_CLONE/deploy/agent-process-segments.service" ]] \
    || die "missing deploy/agent-process-segments.service in $OLD_CLONE (pull the runtime rename first)"
  [[ -f "$OLD_CLONE/scripts/migrate-paths.mjs" ]] \
    || die "missing scripts/migrate-paths.mjs in $OLD_CLONE (pull the runtime rename first)"

  pair_label "data directory" "$OLD_DATA" "$NEW_DATA"
  pair_label "config directory" "$OLD_CONFIG_DIR" "$NEW_CONFIG_DIR"
  pair_label "state directory" "$OLD_STATE_DIR" "$NEW_STATE_DIR"
  pair_label "database" "$OLD_DB" "$NEW_DB"

  same_device "$OLD_CLONE" "$(dirname "$NEW_CLONE")" "clone"
  same_device "$OLD_DATA" "$(dirname "$NEW_DATA")" "data directory"
  same_device "$OLD_CONFIG_DIR" "$(dirname "$NEW_CONFIG_DIR")" "config directory"
  same_device "$OLD_STATE_DIR" "$(dirname "$NEW_STATE_DIR")" "state directory"
  same_device "$OLD_DB" "$(dirname "$NEW_CLONE")" "database"

  detect_service_settings
  detect_terminal_settings "$OLD_UNIT"
  classify_terminal_unit "$OLD_CLONE"

  [[ -f "$OLD_CONFIG" ]] || die "missing $OLD_CONFIG"
  [[ -f "$OLD_PROCESS" ]] || die "missing $OLD_PROCESS"
  [[ -f "$OLD_ERROR_LOG" ]] || die "missing $OLD_ERROR_LOG"

  inspect_db "$OLD_DB" "$WORK_DIR/db-preflight.json" "$OLD_CLONE"

  if unit_active "$OLD_UNIT"; then
    OLD_ACTIVE=1
    api_get /api/config >"$WORK_DIR/config-preflight.json" \
      || die "the old unit is active but http://127.0.0.1:$PORT/api/config is unreachable"
    MASTER_ENABLED="$(json_get "$WORK_DIR/config-preflight.json" master.enabled)"
    [[ "$MASTER_ENABLED" == "true" || "$MASTER_ENABLED" == "false" ]] \
      || die "could not read master.enabled from /api/config"
  else
    OLD_ACTIVE=0
    MASTER_ENABLED="false"
  fi

  if unit_active "$NEW_UNIT"; then
    die "both $OLD_UNIT and $NEW_UNIT are active; inspect manually"
  fi
}

plan() {
  log "plan: old clone   ${OLD_CLONE}"
  log "plan: new clone   ${NEW_CLONE}"
  log "plan: old unit    ${OLD_UNIT}"
  log "plan: new unit    ${NEW_UNIT}"
  log "plan: harness     ${HARNESS} (${HARNESS_BIN})"
  log "plan: port        ${PORT}"
  log "plan: data        ${OLD_DATA} -> ${NEW_DATA}"
  log "plan: config      ${OLD_CONFIG_DIR} -> ${NEW_CONFIG_DIR}"
  log "plan: state       ${OLD_STATE_DIR} -> ${NEW_STATE_DIR}"
  log "plan: database    ${OLD_DB} -> ${NEW_DB}"
  log "plan: would pause master.enabled=${MASTER_ENABLED} and drain working turns"
  log "plan: would stop and disable ${OLD_UNIT}"
  log "plan: would capture authoritative database counts and integrity"
  log "plan: would fetch/pull ${DEFAULT_BRANCH} and run npm run build"
  log "plan: would move the clone ${OLD_CLONE} -> ${NEW_CLONE}"
  log "plan: would move data directory ${OLD_DATA} -> ${NEW_DATA}"
  log "plan: would move config directory ${OLD_CONFIG_DIR} -> ${NEW_CONFIG_DIR}"
  log "plan: would move state directory ${OLD_STATE_DIR} -> ${NEW_STATE_DIR}"
  log "plan: would move database ${OLD_DB} -> ${NEW_DB}"
  log "plan: would repair registered git worktrees"
  log "plan: would back up the old unit/drop-ins"
  log "plan: would install ${NEW_UNIT}.service and migrate the harness drop-in"
  plan_terminal_unit
  log "plan: would start ${NEW_UNIT} and verify health, environment, database, and UI"
  log "plan: would restore master.enabled=${MASTER_ENABLED}"
  if [[ "$NO_PRUNE" -eq 1 ]]; then
    log "plan: would skip pruning (--no-prune)"
  else
    local pruner preview status
    pruner="$(check_pruner)" || exit 2
    log "plan: would prune cutover runs (--keep-runs $KEEP_RUNS --keep-days $KEEP_DAYS)"
    if preview="$(node "$pruner" --root "$RUN_ROOT" --keep-runs "$KEEP_RUNS" --keep-days "$KEEP_DAYS" --dry-run 2>&1)"; then
      status=0
    else
      status=$?
    fi
    if [[ -n "$preview" ]]; then
      printf '%s\n' "$preview"
    fi
    if (( status != 0 )); then
      log "plan: WARNING: prune preview failed (exit $status)"
    fi
  fi
  log "plan: dry run complete; nothing was changed"
}

detach_cutover() {
  local prune_buffer="$WORK_DIR/prune-before.log"
  pre_launch_prune "$prune_buffer"

  RUN_DIR="${RUN_ROOT}/runs/$(date -u +%Y%m%dT%H%M%SZ)"
  prepare_run_dir "$RUN_DIR"
  mkdir -p "$RUN_DIR/backup/systemd"
  cp "$ORIGINAL_SCRIPT" "$RUN_DIR/cutover.sh"
  chmod +x "$RUN_DIR/cutover.sh"
  write_state launched
  if [[ "$NO_PRUNE" -eq 1 ]]; then
    log "pruning skipped (--no-prune)"
  else
    log "prune before launch (--keep-runs $KEEP_RUNS --keep-days $KEEP_DAYS)"
    if [[ -f "$prune_buffer" ]]; then
      cat "$prune_buffer" >>"$RUN_DIR/cutover.log"
      cat "$prune_buffer"
    fi
  fi
  log "launching detached cutover in $RUN_DIR"
  local unit
  unit="aps-cutover-$(date +%s)"
  local args=(--run --run-dir "$RUN_DIR" --home "$HOME" --old-clone "$OLD_CLONE" --new-clone "$NEW_CLONE" --wait-seconds "$WAIT_SECONDS")
  [[ -n "$REQUEST_ID" ]] && args+=(--request-id "$REQUEST_ID")
  [[ "$ALLOW_BUSY" -eq 1 ]] && args+=(--allow-busy)
  if [[ "$NO_PRUNE" -eq 1 ]]; then
    args+=(--no-prune)
  else
    args+=(--keep-runs "$KEEP_RUNS" --keep-days "$KEEP_DAYS")
  fi

  local auth_props=()
  if [[ -n "$AUTH_TOKEN" && "$AUTH_TOKEN_SOURCE" == "env" ]]; then
    AUTH_ENV_FILE="$RUN_DIR/.api-auth.env"
    (umask 077; printf 'APS_AUTH_TOKEN=%s\n' "$AUTH_TOKEN" >"$AUTH_ENV_FILE")
    chmod 600 "$AUTH_ENV_FILE"
    auth_props=(--property=EnvironmentFile="$AUTH_ENV_FILE")
  fi

  systemd-run --user --unit="$unit" --collect --property=Type=oneshot \
    "${auth_props[@]}" \
    --setenv=HOME="$HOME" --setenv=PATH="$PATH" --working-directory="$HOME" \
    /bin/bash "$RUN_DIR/cutover.sh" "${args[@]}"
  log "detached unit: $unit"
  log "follow: journalctl --user -u $unit -f"
  log "state:  $RUN_DIR/state"
  ln -sfn "$RUN_DIR" "$RUN_ROOT/latest"
}

pause_and_drain() {
  PAUSED=0
  if [[ "$OLD_ACTIVE" -ne 1 ]]; then
    log "old unit is not active; skipping master pause and drain"
    return 0
  fi
  if [[ -n "$REQUEST_ID" ]]; then
    api_get "/api/requests/$REQUEST_ID" >/dev/null \
      || die "request $REQUEST_ID not found at http://127.0.0.1:$PORT"
  fi

  api_get /api/config >"$RUN_DIR/config-before.json"
  MASTER_ENABLED="$(json_get "$RUN_DIR/config-before.json" master.enabled)"
  [[ "$MASTER_ENABLED" == "true" || "$MASTER_ENABLED" == "false" ]] \
    || die "could not read master.enabled"
  api_patch_config '{"master":{"enabled":false}}'
  PAUSED=1
  log "master paused; waiting for active turns to drain"

  if [[ "$ALLOW_BUSY" -eq 1 ]]; then
    log "WARNING: --allow-busy is set; active turns may be interrupted"
    return 0
  fi

  local deadline=$((SECONDS + WAIT_SECONDS))
  local working=999
  while (( SECONDS < deadline )); do
    if ! working="$(count_working)"; then
      die "could not read /api/requests while draining"
    fi
    if [[ "$working" == "0" ]]; then
      sleep 2
      working="$(count_working)" || die "could not re-read /api/requests while draining"
      [[ "$working" == "0" ]] && break
    fi
    sleep 2
  done
  [[ "$working" == "0" ]] || die "timed out waiting for $working working turn(s) to drain"
  log "all active turns drained"
}

capture_before() {
  inspect_db "$OLD_DB" "$RUN_DIR/db-before.json" "$OLD_CLONE"
  cp "$OLD_ERROR_LOG" "$RUN_DIR/errors.log.before"
  CONFIG_HASH="$(sha "$OLD_CONFIG")"
  PROCESS_HASH="$(sha "$OLD_PROCESS")"
  REQUEST_DIRS="$(request_dir_count "$OLD_DATA")"
  node - "$RUN_DIR/db-before.json" "$RUN_DIR/before.json" \
    "$HEAD_SHA" "$CONFIG_HASH" "$PROCESS_HASH" "$REQUEST_DIRS" \
    "$OLD_CLONE" "$OLD_DB" "$OLD_DATA" <<'NODE'
const fs = require('node:fs');
const [dbPath, outPath, head, configHash, processHash, requestDirs, clone, db, data] =
  process.argv.slice(2);
const inspected = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      head,
      clone,
      db,
      data,
      configHash,
      processHash,
      requestDirs: Number(requestDirs),
      dbIntegrity: inspected.integrity,
      dbCounts: inspected.counts,
    },
    null,
    2,
  ),
);
NODE
}

capture_worktrees() {
  git -C "$OLD_CLONE" worktree list --porcelain \
    | awk '/^worktree /{print substr($0, 10)}' >"$RUN_DIR/worktrees.before"
}

repair_worktrees() {
  local path translated repaired=0
  while IFS= read -r path; do
    [[ -z "$path" ]] && continue
    translated="$path"
    if [[ "$translated" == "$OLD_CLONE/"* ]]; then
      translated="$NEW_CLONE${translated#"$OLD_CLONE"}"
    fi
    if [[ "$translated" == "$HOME/.sandbox-harness/"* ]]; then
      translated="$NEW_DATA${translated#"$HOME/.sandbox-harness"}"
    fi
    [[ "$translated" == "$NEW_CLONE" ]] && continue
    if [[ -e "$translated/.git" ]]; then
      if git -C "$NEW_CLONE" worktree repair "$translated" >>"$RUN_DIR/cutover.log" 2>&1; then
        repaired=$((repaired + 1))
      else
        log "WARNING: could not repair worktree $translated"
      fi
    fi
  done <"$RUN_DIR/worktrees.before"
  git -C "$NEW_CLONE" worktree prune >>"$RUN_DIR/cutover.log" 2>&1 || true
  log "repaired $repaired git worktree(s)"
}

backup_dist() {
  DIST_BACKED_UP=0
  if [[ -d "$OLD_CLONE/src/server/dist" || -d "$OLD_CLONE/src/web/dist" ]]; then
    install -d "$RUN_DIR/dist"
    [[ -d "$OLD_CLONE/src/server/dist" ]] && cp -a "$OLD_CLONE/src/server/dist" "$RUN_DIR/dist/server"
    [[ -d "$OLD_CLONE/src/web/dist" ]] && cp -a "$OLD_CLONE/src/web/dist" "$RUN_DIR/dist/web"
    DIST_BACKED_UP=1
  fi
}

restore_dist() {
  if [[ "$DIST_BACKED_UP" -eq 1 && "$MOVED" -eq 0 && "$STOPPED" -eq 0 ]]; then
    if [[ -d "$RUN_DIR/dist/server" ]]; then
      rm -rf "$OLD_CLONE/src/server/dist"
      cp -a "$RUN_DIR/dist/server" "$OLD_CLONE/src/server/dist"
    fi
    if [[ -d "$RUN_DIR/dist/web" ]]; then
      rm -rf "$OLD_CLONE/src/web/dist"
      cp -a "$RUN_DIR/dist/web" "$OLD_CLONE/src/web/dist"
    fi
    log "restored the pre-build dist directories"
  fi
}

backup_systemd() {
  local unit_dir="$HOME/.config/systemd/user"
  install -d "$RUN_DIR/backup/systemd"
  if [[ -f "$unit_dir/$OLD_UNIT.service" ]]; then
    cp -a "$unit_dir/$OLD_UNIT.service" "$RUN_DIR/backup/systemd/"
  fi
  if [[ -d "$unit_dir/$OLD_UNIT.service.d" ]]; then
    cp -a "$unit_dir/$OLD_UNIT.service.d" "$RUN_DIR/backup/systemd/"
  fi
  if [[ -f "$unit_dir/$NEW_UNIT.service" ]]; then
    cp -a "$unit_dir/$NEW_UNIT.service" "$RUN_DIR/backup/systemd/$NEW_UNIT.service.previous"
  fi
  if [[ -d "$unit_dir/$NEW_UNIT.service.d" ]]; then
    cp -a "$unit_dir/$NEW_UNIT.service.d" "$RUN_DIR/backup/systemd/$NEW_UNIT.service.d.previous"
  fi
}

install_unit() {
  local unit_dir="$HOME/.config/systemd/user"
  install -d "$unit_dir" "$unit_dir/$NEW_UNIT.service.d"
  cp "$NEW_CLONE/deploy/agent-process-segments.service" "$unit_dir/$NEW_UNIT.service"

  if [[ -n "$HARNESS_RAW" ]]; then
    {
      printf '[Service]\n'
      printf 'Environment=APS_HARNESS=%s\n' "$HARNESS"
      printf 'Environment=APS_HARNESS_BIN=%s\n' "$HARNESS_BIN"
    } >"$unit_dir/$NEW_UNIT.service.d/harness.conf"
  fi
  if [[ "$HOST" != "127.0.0.1" ]]; then
    printf '[Service]\nEnvironment=APS_HOST=%s\n' "$HOST" \
      >"$unit_dir/$NEW_UNIT.service.d/host.conf"
  fi
  if [[ "$PORT" != "7391" ]]; then
    printf '[Service]\nEnvironment=APS_PORT=%s\n' "$PORT" \
      >"$unit_dir/$NEW_UNIT.service.d/port.conf"
  fi

  systemctl --user daemon-reload
  systemctl --user enable --now "$NEW_UNIT"
}

wait_for_health() {
  local deadline=$((SECONDS + 60))
  while (( SECONDS < deadline )); do
    if curl -fsS --max-time 2 "$(api_url /health)" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

verify_live() {
  unit_active "$NEW_UNIT" || die "$NEW_UNIT is not active"
  wait_for_health || die "$NEW_UNIT did not become healthy"

  local pid cwd
  pid="$(systemctl --user show "$NEW_UNIT" -p MainPID --value)"
  [[ -n "$pid" && "$pid" != "0" ]] || die "$NEW_UNIT has no main process"
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  [[ "$cwd" == "$NEW_CLONE" ]] || die "main process cwd is '$cwd', expected '$NEW_CLONE'"

  local unit_env
  unit_env="$(systemctl --user show "$NEW_UNIT" -p Environment --value)"
  printf '%s' "$unit_env" | grep -q 'APS_DB=' || die "new unit has no APS_DB"
  printf '%s' "$unit_env" | grep -q 'APS_DATA_DIR=' || die "new unit has no APS_DATA_DIR"
  if printf '%s' "$unit_env" | grep -q 'SBOX_'; then
    die "new unit still exposes SBOX_* environment"
  fi

  local proc_env
  proc_env="$(tr '\0' '\n' <"/proc/$pid/environ")"
  printf '%s' "$proc_env" | grep -q 'APS_HARNESS=' || die "new process has no APS_HARNESS"
  if printf '%s' "$proc_env" | grep -q '^SBOX_'; then
    die "new process still has SBOX_* environment"
  fi

  local models harness source deadline
  deadline=$((SECONDS + 60))
  harness=""
  source=""
  while (( SECONDS < deadline )); do
    models="$(api_get /api/models)"
    harness="$(printf '%s' "$models" | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).harness||"")))')"
    source="$(printf '%s' "$models" | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).source||"")))')"
    [[ "$harness" == "$HARNESS" && "$source" == "probe" ]] && break
    sleep 2
  done
  [[ "$harness" == "$HARNESS" ]] || die "/api/models harness is '$harness', expected '$HARNESS'"
  [[ "$source" == "probe" ]] || die "/api/models source is '$source', expected 'probe'"

  local title
  title="$(api_get / | grep -o '<title>[^<]*</title>' | head -1 || true)"
  [[ "$title" == "<title>Agent Process Segments</title>" ]] \
    || die "unexpected UI title: ${title:-missing}"

  local request_count before_count
  request_count="$(api_get /api/requests | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).length)))')"
  before_count="$(node -e 'const fs=require("node:fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).dbCounts.requests))' "$RUN_DIR/before.json")"
  [[ "$request_count" == "$before_count" ]] \
    || die "request count is $request_count, expected $before_count"

  inspect_db "$NEW_DB" "$RUN_DIR/db-after.json" "$NEW_CLONE"
  compare_db_counts "$RUN_DIR/db-before.json" "$RUN_DIR/db-after.json"

  local process_hash new_request_dirs
  process_hash="$(sha "$NEW_PROCESS")"
  [[ "$process_hash" == "$PROCESS_HASH" ]] || die "process.json changed during cutover"
  new_request_dirs="$(request_dir_count "$NEW_DATA")"
  [[ "$new_request_dirs" == "$REQUEST_DIRS" ]] \
    || die "request directory count is $new_request_dirs, expected $REQUEST_DIRS"
  if [[ -f "$NEW_ERROR_LOG" ]]; then
    cmp -s -n "$(stat -c '%s' "$RUN_DIR/errors.log.before")" \
      "$RUN_DIR/errors.log.before" "$NEW_ERROR_LOG" \
      || die "errors.log lost its pre-cutover prefix"
  else
    die "errors.log is missing at $NEW_ERROR_LOG"
  fi

  if [[ -f "$RUN_DIR/config-before.json" ]]; then
    api_get /api/config >"$RUN_DIR/config-after-paused.json"
    node -e '
      const fs = require("node:fs");
      const util = require("node:util");
      const left = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const right = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      left.master = { ...left.master, enabled: false };
      right.master = { ...right.master, enabled: false };
      delete left.path;
      delete right.path;
      if (!util.isDeepStrictEqual(left, right)) {
        console.error("config trees differ after cutover");
        process.exit(1);
      }
    ' "$RUN_DIR/config-before.json" "$RUN_DIR/config-after-paused.json"
  fi

  node - "$RUN_DIR/before.json" "$RUN_DIR/db-after.json" "$RUN_DIR/after.json" \
    "$HEAD_SHA" "$harness" "$source" "$request_count" <<'NODE'
const fs = require('node:fs');
const [beforePath, dbPath, outPath, head, harness, source, requestCount] =
  process.argv.slice(2);
const before = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
const afterDb = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      head,
      harness,
      source,
      requestCount: Number(requestCount),
      before,
      db: afterDb,
      verifiedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);
NODE
  log "live verification passed"
}

restore_master() {
  if [[ "$PAUSED" -ne 1 ]]; then
    return 0
  fi
  api_patch_config "{\"master\":{\"enabled\":${MASTER_ENABLED}}}"
  api_get /api/config >"$RUN_DIR/config-after.json"
  json_equal_without_path "$RUN_DIR/config-before.json" "$RUN_DIR/config-after.json" \
    || die "restored config does not match the pre-cutover config"
  PAUSED=0
  log "master.enabled restored to $MASTER_ENABLED"
}

remove_old_unit() {
  local unit_dir="$HOME/.config/systemd/user"
  rm -f "$unit_dir/$OLD_UNIT.service"
  rm -rf "$unit_dir/$OLD_UNIT.service.d"
  rm -f "$unit_dir/default.target.wants/$OLD_UNIT.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
}

pick_existing() {
  if [[ -e "$1" ]]; then
    printf '%s' "$1"
  else
    printf '%s' "$2"
  fi
}

rollback() {
  if [[ "$ROLLED_BACK" -eq 1 ]]; then
    return 0
  fi
  ROLLED_BACK=1
  set +e
  log "rolling back"
  restore_terminal_unit
  if [[ "$NEW_STARTED" -eq 1 ]]; then
    systemctl --user stop "$NEW_UNIT" >/dev/null 2>&1 || true
    systemctl --user disable "$NEW_UNIT" >/dev/null 2>&1 || true
  fi

  local unit_dir="$HOME/.config/systemd/user"
  if [[ "$MOVED" -eq 1 || "$STOPPED" -eq 1 ]]; then
    install -d "$unit_dir/$OLD_UNIT.service.d"
    if [[ -f "$RUN_DIR/backup/systemd/$OLD_UNIT.service" ]]; then
      cp -a "$RUN_DIR/backup/systemd/$OLD_UNIT.service" "$unit_dir/$OLD_UNIT.service"
    fi
    if [[ -d "$RUN_DIR/backup/systemd/$OLD_UNIT.service.d" ]]; then
      cp -a "$RUN_DIR/backup/systemd/$OLD_UNIT.service.d/." "$unit_dir/$OLD_UNIT.service.d/"
    fi
    if [[ "$MOVED" -eq 1 ]]; then
      local rb_db rb_data rb_config rb_process rb_error
      rb_db="$(pick_existing "$NEW_DB" "$NEW_CLONE/sandbox-harness.sqlite")"
      rb_data="$(pick_existing "$NEW_DATA" "$OLD_DATA")"
      rb_config="$(pick_existing "$NEW_CONFIG" "$OLD_CONFIG")"
      rb_process="$(pick_existing "$NEW_PROCESS" "$OLD_PROCESS")"
      rb_error="$(pick_existing "$NEW_ERROR_LOG" "$OLD_ERROR_LOG")"
      {
        printf '[Service]\n'
        printf 'WorkingDirectory=%s\n' "$NEW_CLONE"
        printf 'Environment=SBOX_DB=%s\n' "$rb_db"
        printf 'Environment=SBOX_WEB_DIR=%s\n' "$NEW_CLONE/src/web/dist"
        printf 'Environment=SBOX_DOCS_DIR=%s\n' "$NEW_CLONE/docs"
        printf 'Environment=SBOX_DATA_DIR=%s\n' "$rb_data"
        printf 'Environment=SBOX_CONFIG=%s\n' "$rb_config"
        printf 'Environment=SBOX_PROCESS=%s\n' "$rb_process"
        printf 'Environment=SBOX_ERROR_LOG=%s\n' "$rb_error"
        printf 'Environment=SBOX_HARNESS=%s\n' "$HARNESS"
        printf 'Environment=SBOX_HARNESS_BIN=%s\n' "$HARNESS_BIN"
      } >"$unit_dir/$OLD_UNIT.service.d/zz-rollback.conf"
    fi
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    systemctl --user enable --now "$OLD_UNIT" >/dev/null 2>&1 || true
    if ! wait_for_health; then
      log "WARNING: rollback unit did not become healthy; inspect journalctl --user -u $OLD_UNIT"
    fi
    write_state rolled-back
  else
    write_state failed
  fi

  restore_dist
  if [[ "$PAUSED" -eq 1 ]]; then
    api_patch_config "{\"master\":{\"enabled\":${MASTER_ENABLED}}}" >/dev/null 2>&1 || true
  fi
  if [[ "$MOVED" -eq 1 || "$STOPPED" -eq 1 ]]; then
    post_run_prune rolled-back || true
  else
    post_run_prune failed || true
  fi
  log "rollback finished; backup: $RUN_DIR/backup"
  set -e
}

on_error() {
  local rc=$?
  local line="$1"
  # set -E inherits this trap into subshells. Only the top-level shell rolls back;
  # a subshell exits with the failing status so the parent's trap runs once.
  if [[ "${BASH_SUBSHELL:-0}" -gt 0 ]]; then
    exit "$rc"
  fi
  set +e
  log "failed at line $line (exit $rc)"
  rollback
  exit "$rc"
}

on_signal() {
  local signal="$1"
  log "received $signal"
  rollback
  exit 130
}

run_cutover() {
  if [[ "$NO_PRUNE" -eq 0 ]]; then
    check_pruner >/dev/null || exit 2
  fi
  prepare_run_dir "$RUN_DIR"
  mkdir -p "$RUN_DIR/backup/systemd"
  touch "$RUN_DIR/cutover.log"
  write_state running
  log "starting cutover run in $RUN_DIR"

  PAUSED=0
  STOPPED=0
  MOVED=0
  NEW_STARTED=0
  ALREADY_MIGRATED=0
  OLD_ACTIVE=0
  MASTER_ENABLED=false
  DIST_BACKED_UP=0
  ROLLED_BACK=0
  TERMINAL_UNIT_PATH=""
  TERMINAL_UNIT_ACTION=""
  TERMINAL_UNIT_REASON=""
  TERMINAL_UNIT_ACTIVE=0
  TERMINAL_UNIT_EXISTED=0
  TERMINAL_UNIT_INSTALLED=0
  TERMINAL_UNIT_STARTED=0
  TERMINAL_UNIT_BACKUP=""

  trap 'on_error $LINENO' ERR
  trap 'on_signal INT' INT
  trap 'on_signal TERM' TERM

  check_preflight
  if [[ "$ALREADY_MIGRATED" -eq 1 ]]; then
    log "already migrated: $NEW_CLONE exists and the legacy paths are gone"
    if ! unit_active "$NEW_UNIT"; then
      die "paths are migrated but $NEW_UNIT is not active; inspect the previous run and start it manually"
    fi
    install_terminal_unit
    write_state success
    trap - ERR INT TERM
    post_run_prune success || true
    return 0
  fi

  pause_and_drain

  # Build only after the drain so no turn can spawn a half-written MCP server.
  log "fetching and building $DEFAULT_BRANCH"
  git -C "$OLD_CLONE" fetch origin --prune
  git -C "$OLD_CLONE" pull --ff-only origin "$DEFAULT_BRANCH"
  HEAD_SHA="$(git -C "$OLD_CLONE" rev-parse HEAD)"
  # The pull may add or change the terminal unit; classify the tree that will
  # become the new clone rather than the pre-plan checkout.
  classify_terminal_unit "$OLD_CLONE"
  backup_dist
  ( cd "$OLD_CLONE" && npm run build ) >>"$RUN_DIR/cutover.log" 2>&1
  log "built $HEAD_SHA"

  capture_worktrees

  log "stopping $OLD_UNIT"
  systemctl --user stop "$OLD_UNIT"
  STOPPED=1
  local deadline=$((SECONDS + 30))
  while unit_active "$OLD_UNIT" && (( SECONDS < deadline )); do
    sleep 1
  done
  unit_active "$OLD_UNIT" && die "$OLD_UNIT did not stop"
  systemctl --user disable "$OLD_UNIT" >/dev/null 2>&1 || true
  deadline=$((SECONDS + 15))
  while curl -fsS --max-time 1 "$(api_url /health)" >/dev/null 2>&1 && (( SECONDS < deadline )); do
    sleep 1
  done
  if curl -fsS --max-time 1 "$(api_url /health)" >/dev/null 2>&1; then
    die "port $PORT is still serving after $OLD_UNIT stopped"
  fi

  capture_before
  log "moving clone $OLD_CLONE -> $NEW_CLONE"
  mv "$OLD_CLONE" "$NEW_CLONE"
  MOVED=1

  log "migrating runtime paths"
  local clean_env=(env -u SBOX_DB -u SBOX_DATA_DIR -u SBOX_CONFIG -u SBOX_PROCESS -u SBOX_ERROR_LOG -u APS_DB -u APS_DATA_DIR -u APS_CONFIG -u APS_PROCESS -u APS_ERROR_LOG)
  ( cd "$NEW_CLONE" && "${clean_env[@]}" node scripts/migrate-paths.mjs --dry-run --home "$HOME" --cwd "$NEW_CLONE" ) >>"$RUN_DIR/cutover.log" 2>&1
  ( cd "$NEW_CLONE" && "${clean_env[@]}" node scripts/migrate-paths.mjs --home "$HOME" --cwd "$NEW_CLONE" ) >>"$RUN_DIR/cutover.log" 2>&1
  log "path migration completed"

  [[ -e "$NEW_DB" && -e "$NEW_DATA" && -e "$NEW_CONFIG_DIR" && -e "$NEW_STATE_DIR" ]] \
    || die "migration did not create the expected new paths"
  [[ ! -e "$OLD_DATA" && ! -e "$OLD_CONFIG_DIR" && ! -e "$OLD_STATE_DIR" ]] \
    || die "legacy data/config/state paths still exist after migration"
  [[ ! -e "$NEW_CLONE/sandbox-harness.sqlite" ]] \
    || die "legacy database name still exists after migration"

  AUTH_DATA_DIR="$NEW_DATA"
  reset_api_auth

  repair_worktrees
  backup_systemd
  install_terminal_unit

  log "installing $NEW_UNIT"
  NEW_STARTED=1
  install_unit
  reset_api_auth
  verify_live
  restore_master

  remove_old_unit
  write_state success
  trap - ERR INT TERM
  post_run_prune success || true
  log "cutover complete; state=$RUN_DIR/state log=$RUN_DIR/cutover.log"
}

# ---- argument parsing ----------------------------------------------------

read_count() {
  local flag="$1" value="$2" parsed
  if [[ ! "$value" =~ ^[0-9]{1,6}$ ]]; then
    printf '%s needs a non-negative integer (maximum 100000)\n' "$flag" >&2
    exit 2
  fi
  parsed=$((10#$value))
  if (( parsed > 100000 )); then
    printf '%s must be at most 100000\n' "$flag" >&2
    exit 2
  fi
  printf '%s' "$parsed"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --detach) DETACH=1; shift ;;
    --request-id)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--request-id needs a value' >&2; exit 2; }
      REQUEST_ID="$2"; shift 2 ;;
    --home)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--home needs a directory' >&2; exit 2; }
      HOME_ARG="$2"; shift 2 ;;
    --old-clone)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--old-clone needs a directory' >&2; exit 2; }
      OLD_CLONE="$2"; shift 2 ;;
    --new-clone)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--new-clone needs a directory' >&2; exit 2; }
      NEW_CLONE="$2"; shift 2 ;;
    --wait-seconds)
      [[ $# -ge 2 && "$2" =~ ^[0-9]+$ ]] || { printf '%s\n' '--wait-seconds needs a non-negative integer' >&2; exit 2; }
      WAIT_SECONDS="$2"; shift 2 ;;
    --allow-busy) ALLOW_BUSY=1; shift ;;
    --keep-runs)
      [[ $# -ge 2 ]] || { printf '%s\n' '--keep-runs needs a value' >&2; exit 2; }
      KEEP_RUNS="$(read_count --keep-runs "$2")"
      shift 2 ;;
    --keep-days)
      [[ $# -ge 2 ]] || { printf '%s\n' '--keep-days needs a value' >&2; exit 2; }
      KEEP_DAYS="$(read_count --keep-days "$2")"
      shift 2 ;;
    --no-prune) NO_PRUNE=1; shift ;;
    --run) INTERNAL_RUN=1; shift ;;
    --run-dir)
      [[ $# -ge 2 && -n "$2" ]] || { printf '%s\n' '--run-dir needs a directory' >&2; exit 2; }
      RUN_DIR_ARG="$2"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

HOME="$(normalize_path "$HOME_ARG")"
export HOME
OLD_CLONE="$(normalize_path "${OLD_CLONE:-$HOME/AgentProcessSegments}")"
if [[ ! -d "$OLD_CLONE" && "$OLD_CLONE" == "$HOME/AgentProcessSegments" && -d "$HOME/sandbox-harness" ]]; then
  OLD_CLONE="$HOME/sandbox-harness"
fi
NEW_CLONE="$(normalize_path "${NEW_CLONE:-$HOME/agent-process-segments}")"
RUN_ROOT="$HOME/.aps-cutover"

if [[ "$DRY_RUN" -eq 1 && "$DETACH" -eq 1 ]]; then
  printf '%s\n' '--dry-run and --detach cannot be combined' >&2
  exit 2
fi
if [[ "$INTERNAL_RUN" -eq 1 ]]; then
  [[ -n "$RUN_DIR_ARG" ]] || { printf '%s\n' '--run needs --run-dir' >&2; exit 2; }
  RUN_DIR="$(normalize_path "$RUN_DIR_ARG")"
else
  RUN_DIR=""
fi

# A private scratch directory is used for read-only preflight snapshots.
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aps-cutover-work.XXXXXX")"
cleanup_work() {
  rm -rf "$WORK_DIR"
  cleanup_api_auth
}
trap cleanup_work EXIT

ALREADY_MIGRATED=0
OLD_ACTIVE=0
MASTER_ENABLED=false

if [[ "$INTERNAL_RUN" -eq 1 ]]; then
  run_cutover
  exit 0
fi

check_preflight
if [[ "$ALREADY_MIGRATED" -eq 1 ]]; then
  log "already migrated: $NEW_CLONE exists and the legacy paths are gone"
  if ! unit_active "$NEW_UNIT"; then
    log "ERROR: paths are migrated but $NEW_UNIT is not active; inspect the previous run and start it manually"
    exit 1
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    plan_terminal_unit
    log "dry run complete; nothing was changed"
    exit 0
  fi
  install_terminal_unit
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  plan
  exit 0
fi

if [[ "$DETACH" -eq 1 ]]; then
  detach_cutover
  exit 0
fi

printf '%s\n' "Refusing to run a live cutover without --detach or --dry-run." >&2
printf '%s\n' "Run --dry-run first, then --detach; see deploy/vps.md." >&2
exit 2
