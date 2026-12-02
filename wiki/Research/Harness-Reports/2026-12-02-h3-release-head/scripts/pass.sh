#!/usr/bin/env bash
# One foreground H3 pass at the release HEAD (<= 590 s). Resumable: re-run until remaining=0.
#   pass.sh main            qwen3:4b + cogito:8b, k=5, seed 5000 (criteria 1, 4)
#   pass.sh capable         qwen3:14b, k=3, seed 5000 via run-h3-extra.ts (criterion 3, no-harm tier)
# Refuses when a behavior package is dirty or changed since the pinned harness commit,
# so every cell runs the same harness code.
R=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
D=$R/wiki/Research/Harness-Reports/2026-12-02-h3-release-head
PIN=ef7bd581b
BEHAVIOR="packages/reasoning packages/tools packages/llm-provider packages/runtime packages/core packages/memory packages/benchmarks/src packages/prompts packages/guardrails packages/judgment packages/verification packages/cost packages/reactive-intelligence"
cd "$R" || exit 3
if [ -n "$(git status --porcelain -- $BEHAVIOR | grep -v '^??')" ] || [ -n "$(git diff --name-only $PIN..HEAD -- $BEHAVIOR)" ]; then
  echo "ABORT: behavior package dirty or changed since $PIN"; git status --porcelain -- $BEHAVIOR; git diff --name-only $PIN..HEAD -- $BEHAVIOR; exit 4
fi
log=$D/.passes.log
echo "pass $1 at $(git rev-parse --short HEAD) $(date -u +%H:%M:%S)" >> "$log"
case "$1" in
  main) timeout 590 bun run packages/benchmarks/src/h3/run-h3.ts --tier qwen3:4b,cogito:8b --k 5 --seed 5000 \
          --out "$D/results-main.json" --trace-root "$R/packages/benchmarks/benchmark-traces/h3-release-head" \
          --budget-sec 560 --cell-timeout-sec 180 --start-margin-sec 190 >> "$log" 2>&1 ;;
  capable) timeout 590 bun run "$D/scripts/run-h3-extra.ts" --tier qwen3:14b --k 3 --seed 5000 \
          --out "$D/results-qwen3-14b.json" --trace-root "$R/packages/benchmarks/benchmark-traces/h3-release-head-14b" \
          --budget-sec 560 --cell-timeout-sec 180 --start-margin-sec 190 >> "$log" 2>&1 ;;
  *) echo "usage: pass.sh main|capable"; exit 2 ;;
esac
echo "exit=$?" | tee -a "$log"
grep -a -E '^\[h3\]|PREFLIGHT|foreign|ABORT|error' "$log" | tail -n 3
