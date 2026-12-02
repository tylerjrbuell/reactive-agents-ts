#!/usr/bin/env bash
# One foreground H3 pass at the finished-work fixes (<= 590 s). Resumable: re-run until remaining=0.
#   pass.sh   gemma4:e4b + cogito:8b + qwen3:14b, k=5, seed 6000, tasks rw-7,h3-required-tools,h3-plan-only,rw-3
# Refuses when a behavior package is dirty or changed since the pinned harness commit,
# so every cell runs the same harness code.
R=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
D=$R/wiki/Research/Harness-Reports/2026-12-02-h3-finished-work
PIN=ed2ef5100
BEHAVIOR="packages/reasoning packages/tools packages/llm-provider packages/runtime packages/core packages/memory packages/benchmarks/src packages/prompts packages/guardrails packages/judgment packages/verification packages/cost packages/reactive-intelligence"
cd "$R" || exit 3
if [ -n "$(git status --porcelain -- $BEHAVIOR | grep -v '^??')" ] || [ -n "$(git diff --name-only $PIN..HEAD -- $BEHAVIOR)" ]; then
  echo "ABORT: behavior package dirty or changed since $PIN"; git status --porcelain -- $BEHAVIOR; git diff --name-only $PIN..HEAD -- $BEHAVIOR; exit 4
fi
log=$D/.passes.log
echo "pass at $(git rev-parse --short HEAD) $(date -u +%H:%M:%S)" >> "$log"
timeout 590 bun run "$D/scripts/run-h3-extra.ts" --tier gemma4:e4b,cogito:8b,qwen3:14b --k 5 --seed 6000 \
  --task rw-7,h3-required-tools,h3-plan-only,rw-3 \
  --out "$D/results.json" --trace-root "$R/packages/benchmarks/benchmark-traces/h3-finished-work" \
  --budget-sec 560 --cell-timeout-sec 180 --start-margin-sec 190 >> "$log" 2>&1
echo "exit=$?" | tee -a "$log"
grep -a -E '^\[h3\]|PREFLIGHT|foreign|ABORT|error' "$log" | tail -n 3
