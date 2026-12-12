#!/usr/bin/env bash
# Repo-local wrapper for the pinned tylerjrbuell/wardens CLI.
#
# Lets any harness (Antigravity, Codex, Cursor, OpenCode, or CI) run the same
# warden contract as Claude Code:
#   scripts/warden.sh check-brief <file|-> [--warden <name>] [--json]
#   scripts/warden.sh check-diff --warden <name> [--staged] [--base <ref>] [--json]
#   scripts/warden.sh check-report <file|-> [--warden <name>] [--json]
#   scripts/warden.sh doctor [--strict]
#   scripts/warden.sh team [--json] | stats [--json] | route <path...>
#   scripts/warden.sh hook pre-tool|subagent-stop --harness <claude|antigravity|cursor|opencode>
#
# Resolution order:
#   1. WARDENS_CLI=/path/to/warden.mjs (explicit local override)
#   2. Cached pinned copy under node_modules/.cache/wardens/ (or $XDG_CACHE_HOME/wardens/)
#   3. Download pinned commit WARDENS_SHA from GitHub and cache atomically
#
# Hook invocations (`scripts/warden.sh hook ...`) fail OPEN (exit 0) if offline
# with a cold cache or missing node, so a harness session is never bricked.

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WARDENS_SHA="${WARDENS_SHA:-e8e3b7bab562ceb9a2bec59c9ea9b2b74f49447b}"
SUBCMD="${1:-}"

fail_or_open() {
  local msg="$1"
  if [ "$SUBCMD" = "hook" ]; then
    exit 0
  fi
  if [ "$SUBCMD" != "--resolve" ]; then
    echo "warden: $msg" >&2
  fi
  exit 1
}

fetch_cli() {
  local dest="$1"
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    if curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github.raw" \
        "https://api.github.com/repos/tylerjrbuell/wardens/contents/bin/warden.mjs?ref=$WARDENS_SHA" \
        -o "$dest" 2>/dev/null; then
      return 0
    fi
  fi
  if curl -fsSL \
      "https://raw.githubusercontent.com/tylerjrbuell/wardens/$WARDENS_SHA/bin/warden.mjs" \
      -o "$dest" 2>/dev/null; then
    return 0
  fi
  curl -fsSL -H "Accept: application/vnd.github.raw" \
    "https://api.github.com/repos/tylerjrbuell/wardens/contents/bin/warden.mjs?ref=$WARDENS_SHA" \
    -o "$dest" 2>/dev/null
}

CLI="${WARDENS_CLI:-}"
if [ -n "$CLI" ]; then
  [ -f "$CLI" ] || fail_or_open "WARDENS_CLI not found: $CLI"
else
  if [ -d "$ROOT/node_modules" ]; then
    CACHE_DIR="$ROOT/node_modules/.cache/wardens"
  else
    CACHE_DIR="${XDG_CACHE_HOME:-${TMPDIR:-/tmp}}/wardens"
  fi
  CLI="$CACHE_DIR/warden-${WARDENS_SHA}.mjs"
  if [ ! -s "$CLI" ]; then
    mkdir -p "$CACHE_DIR"
    tmp="$(mktemp "$CACHE_DIR/warden.XXXXXX")"
    if fetch_cli "$tmp" && [ -s "$tmp" ] && head -n1 "$tmp" | grep -q '^#!/usr/bin/env node'; then
      mv "$tmp" "$CLI"
    else
      rm -f "$tmp"
      fail_or_open "could not fetch wardens CLI @ ${WARDENS_SHA:0:7} (offline or unreachable); set WARDENS_CLI=/path/to/warden.mjs"
    fi
  fi
fi

if [ "$SUBCMD" = "--resolve" ]; then
  printf '%s\n' "$CLI"
  exit 0
fi

command -v node >/dev/null 2>&1 || fail_or_open "node (>= 18) is required on PATH"

export WARDEN_PROJECT_DIR="${WARDEN_PROJECT_DIR:-$ROOT}"
exec node "$CLI" "$@"
