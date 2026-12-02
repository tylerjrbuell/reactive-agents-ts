#!/usr/bin/env bash
# Block up to 170 s while an H3 pass runs (host backgrounds calls over 180 s); print state and the last lines.
P=$(pgrep -f 'run-h3(-extra)?\.ts' | head -1)
[ -n "$P" ] && timeout 170 tail --pid="$P" -f /dev/null
pgrep -f 'run-h3(-extra)?\.ts' >/dev/null && echo running || echo idle
grep -a -E '^\[h3\]|PREFLIGHT|foreign|ABORT|exit=|^pass ' "$(dirname "$0")/../.passes.log" | tail -n "${1:-4}"
