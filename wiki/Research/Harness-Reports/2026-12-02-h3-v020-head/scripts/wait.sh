#!/usr/bin/env bash
# Block up to 175 s while an H3 bench pass runs; print state and the last cell lines.
P=$(ps -eo pid,args | grep -a 'bun run packages/benchmarks/src/h3/run-h3' | grep -a -v grep | awk '{print $1}' | head -1)
[ -n "$P" ] && timeout 175 tail --pid="$P" -f /dev/null
P=$(ps -eo pid,args | grep -a 'bun run packages/benchmarks/src/h3/run-h3' | grep -a -v grep | awk '{print $1}' | head -1)
[ -n "$P" ] && echo "running $P" || echo "idle"
grep -a -E '^\[h3\]|PREFLIGHT|foreign|ABORT|^pass at' "$(dirname "$0")/../.passes.log" | tail -n "${1:-3}"
