#!/usr/bin/env bash
# Full-prefix replay fidelity sweep: fork every listed cell at its last recorded
# call (arm on), so every model call replays and nothing decodes unless the
# rebuilt harness diverges. Skips cells already in the output file. Run from the
# repo root, foreground, under `timeout 590`; re-run until it prints `done`.
#
#   bash replay-all.sh <cells.tsv> <out.json> <trace-root> <results.json> [budget-sec, default 60]
#
# Budget 60 s plus the 100 s fork cap keeps one chunk under the 180 s after
# which the agent harness moves a foreground call to the background.
set -u
cells=$1 out=$2 root=$3 results=$4 budget=${5:-60}
start=$(date +%s)
while IFS=$'\t' read -r cell n; do
  if [ -f "$out" ] && grep -qF "\"cellId\": \"$cell\"" "$out"; then continue; fi
  if [ $(( $(date +%s) - start )) -gt "$budget" ]; then echo "budget: stop, re-run to resume"; exit 0; fi
  bun run packages/benchmarks/src/fork/fork-replay.ts --results "$results" --cell "$cell" --fork-at "$n" --arm on \
    --out "$out" --trace-root "$root" --cell-timeout-sec 100 2>&1 | grep '^\[fork\]' || echo "[fork] $cell FAILED"
done < "$cells"
echo done
