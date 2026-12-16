#!/usr/bin/env bash
# Clean-host proof for the real screenshot capture.
#
# Run this after `npm run build` and a Puppeteer/Chrome install on a host that is
# not already running agent-process-segments-terminal.service. It invokes
# scripts/screenshots.mjs without the deliberate skip flag and fails unless the
# run proved the persistent daemon backend, published a fresh terminal.png, and
# left docs/screenshots identical to the committed bytes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if command -v systemctl >/dev/null 2>&1; then
  if systemctl --user is-active --quiet agent-process-segments-terminal.service 2>/dev/null; then
    echo "screenshot smoke: agent-process-segments-terminal.service is running; stop it and rerun on a clean host" >&2
    exit 1
  fi
  echo "screenshot smoke: no active agent-process-segments-terminal.service"
else
  echo "screenshot smoke: systemctl unavailable; relying on the daemon process check"
fi

if command -v pgrep >/dev/null 2>&1; then
  if pgrep -f 'dist/terminal/daemon-main\.js' >/dev/null 2>&1; then
    echo "screenshot smoke: a terminal daemon is already running; stop it and rerun on a clean host" >&2
    exit 1
  fi
fi

# The capture bundles every glyph. A host DejaVu family could hide a missing
# bundled face, so this proof only runs when fontconfig can show none remains.
if command -v fc-list >/dev/null 2>&1; then
  if fc-list | grep -qi 'DejaVu'; then
    echo "screenshot smoke: DejaVu fonts are installed; remove them and rerun on a clean host" >&2
    fc-list | grep -i 'DejaVu' >&2
    exit 1
  fi
else
  echo "screenshot smoke: fc-list is unavailable; cannot prove the host has no DejaVu fallback" >&2
  exit 1
fi

marker=$(mktemp -t aps-screenshot-smoke-marker.XXXXXX)
log=$(mktemp -t aps-screenshot-smoke-log.XXXXXX)
cleanup() {
  rm -f "$marker" "$log"
}
trap cleanup EXIT
touch "$marker"

# tee keeps the capture output visible; pipefail makes the pipeline fail with
# screenshots.mjs instead of tee.
node scripts/screenshots.mjs 2>&1 | tee "$log"

grep -Fq 'terminal screenshot: persistent daemon backend' "$log" || {
  echo "screenshot smoke: the capture did not prove the persistent daemon backend" >&2
  exit 1
}
grep -Fq 'wrote docs/screenshots/terminal.png' "$log" || {
  echo "screenshot smoke: the capture did not publish docs/screenshots/terminal.png" >&2
  exit 1
}

if [[ ! -s docs/screenshots/terminal.png ]]; then
  echo "screenshot smoke: docs/screenshots/terminal.png is missing or empty" >&2
  exit 1
fi
if [[ ! docs/screenshots/terminal.png -nt "$marker" ]]; then
  echo "screenshot smoke: docs/screenshots/terminal.png was not rewritten by this run" >&2
  exit 1
fi

if ! git_status=$(git status --porcelain -- docs/screenshots); then
  echo "screenshot smoke: could not compare docs/screenshots with the committed baseline" >&2
  exit 1
fi
if [[ -n "$git_status" ]]; then
  echo "screenshot smoke: the fresh capture changed committed screenshot bytes" >&2
  printf '%s\n' "$git_status" >&2
  echo "screenshot smoke: this is host/environment drift or a real rendering regression" >&2
  echo "  inspect against the committed baseline: git checkout -- docs/screenshots && node scripts/screenshots.mjs --check-unchanged" >&2
  echo "  accept a deliberate environment/rendering change: node scripts/screenshots.mjs --accept-environment-change" >&2
  echo "  (add --chrome-archive-revision=<digits> and --chrome-archive-sha256=<64 lowercase hex> for a Chrome build/platform/architecture change)" >&2
  echo "  review the full recaptured set, then commit docs/screenshots/*.png with scripts/e2e/capture-environment.json" >&2
  echo "  discard this run's output: git checkout -- docs/screenshots" >&2
  exit 1
fi

echo "screenshot smoke: terminal.png was refreshed from the persistent daemon backend"
