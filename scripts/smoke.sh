#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
PORT=$(( 7300 + (RANDOM % 200) ))
AUTH_TOKEN="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))")"
AUTH_HEADER="$WORK/auth-header"
umask 077
printf 'Authorization: Bearer %s\n' "$AUTH_TOKEN" >"$AUTH_HEADER"
chmod 600 "$AUTH_HEADER"

APS_DB="$WORK/harness.sqlite" \
APS_DATA_DIR="$WORK/data" \
APS_CONFIG="$WORK/config.json" \
APS_PROCESS="$WORK/process.json" \
APS_ERROR_LOG="$WORK/errors.log" \
APS_AUTH_TOKEN="$AUTH_TOKEN" \
APS_PORT=$PORT \
node "$ROOT/src/server/dist/app.js" >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

READY=0
for _ in {1..60}; do
  if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.1
done

if [[ $READY -ne 1 ]]; then
  echo "server never became healthy on port $PORT" >&2
  cat "$WORK/server.log" >&2
  exit 1
fi

echo "health: $(curl -s "http://127.0.0.1:$PORT/health")"
echo "create: $(curl -s -X POST "http://127.0.0.1:$PORT/api/requests" -H @"$AUTH_HEADER" -H 'content-type: application/json' -d '{"title":"Boot check","body":"real socket"}')"
echo "intake: $(curl -s -H @"$AUTH_HEADER" "http://127.0.0.1:$PORT/api/requests?view=intake")"
echo "models: $(curl -s -H @"$AUTH_HEADER" "http://127.0.0.1:$PORT/api/models" | head -c 160)"
echo "bad:    $(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/api/requests" -H @"$AUTH_HEADER" -H 'content-type: application/json' -d '{"title":""}')"
echo "missing:$(curl -s -o /dev/null -w '%{http_code}' -H @"$AUTH_HEADER" "http://127.0.0.1:$PORT/api/requests/nope")"
