#!/usr/bin/env bash
# Poll helper: wait up to 160 s for the running pass to end; if none is running, start the next one.
# Prints progress (last cell line) while a pass runs; next.sh output when it starts one.
D=$(cd "$(dirname "$0")/.." && pwd)
running() { pgrep -f "(worktrees/bench-[0-9a-f]+/packages/benchmarks/src/h3/run-h3.ts|adaptive-mechanisms/scripts/(next.sh|pass.sh))" > /dev/null; }
w=0; while running && [ $w -lt 160 ]; do timeout 5 tail -f /dev/null; w=$((w + 5)); done
if running; then
  echo "running: $(grep -a '^pass ' "$D/.passes.log" | tail -1 | sed -E 's/.*tier=([^ ]+) arm=([^ ]+).*/\1 \2/') | $(grep -a '^\[h3\] .*solved=' "$D/.passes.log" | tail -1 | cut -c1-110)"
  exit 0
fi
grep -a -E '^\[h3\] ran=|^exit=|PREFLIGHT|connection' "$D/.passes.log" | tail -3
echo "done: $(wc -l < "$D/.done") | $(tail -1 "$D/.done")"
WAIT_SEC=${WAIT_SEC:-120} bash "$D/scripts/next.sh"
