#!/usr/bin/env bash
# Repo-local wrapper for the pinned tylerjrbuell/wardens CLI.
#
# Lets any harness (Antigravity, Codex, Cursor, OpenCode, or CI) run the same
# warden contract as Claude Code:
#   scripts/warden.sh check-brief <file|-> [--warden <name>] [--json]
#   scripts/warden.sh check-diff --warden <name> [--staged] [--base <ref>] [--json]
#   scripts/warden.sh check-report <file|-> [--warden <name>] [--json]
#   scripts/warden.sh memory load <warden> | promote <warden> <report|-> [--only 1,3] | validate <report|-> | check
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
#
# Repo-local extensions (warden memory pilot, wiki/Research/Pilots/2026-12-16-warden-memory-pilot/README.md):
#   `memory ...` runs `repo warden-memory` and never resolves the pinned CLI, so it works offline, with a
#   cold cache and in CI. `check-report` runs the pinned CLI, then validates the report's `memory-proposals`
#   (a repo-local key the pinned CLI ignores) on the same text; it fails if either check fails.

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WARDENS_SHA="${WARDENS_SHA:-9610e338ca110fd91efcb2130f05852a133a3d56}"
SUBCMD="${1:-}"

repo_cli() {
  command -v bun >/dev/null 2>&1 || { echo "warden: bun is required for the repo-local '$SUBCMD' step" >&2; return 1; }
  bun "$ROOT/tools/repo/src/cli.ts" "$@"
}

if [ "$SUBCMD" = "memory" ]; then
  shift
  rc=0
  repo_cli warden-memory "$@" || rc=$?
  exit "$rc"
fi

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

if [ "$SUBCMD" = "check-report" ]; then
  args=("$@")
  src=-1
  i=1
  while [ "$i" -lt "${#args[@]}" ]; do
    case "${args[$i]}" in
      --warden) i=$((i + 1)) ;;
      -) src=$i; break ;;
      -*) ;;
      *) src=$i; break ;;
    esac
    i=$((i + 1))
  done
  if [ "$src" -ge 0 ] && [ "${args[$src]}" = "-" ]; then
    buf="$(mktemp "${TMPDIR:-/tmp}/warden-report.XXXXXX")"
    trap 'rm -f "$buf"' EXIT
    cat > "$buf"
    args[$src]="$buf"
  fi
  rc=0
  node "$CLI" "${args[@]}" || rc=$?
  if [ "$src" -ge 0 ]; then
    # stdout stays the pinned CLI's (JSON-safe for --json callers); the memory check reports on stderr.
    mrc=0
    repo_cli warden-memory validate "${args[$src]}" >&2 || mrc=$?
    [ "$rc" -ne 0 ] || rc=$mrc
  fi
  exit "$rc"
fi

exec node "$CLI" "$@"
