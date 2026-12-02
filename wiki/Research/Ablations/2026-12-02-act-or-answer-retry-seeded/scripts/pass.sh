#!/usr/bin/env bash
# One foreground H3 pass (<= 590 s) for one (tier, arm). Resumable: re-run until remaining=0.
#   pass.sh <cogito:8b|gemma4:e4b|qwen3:14b> <off|on> [extra run-h3 args, e.g. --task h3-continuation --k 1]
# off = RA_ACT_OR_ANSWER unset; on = RA_ACT_OR_ANSWER=1 (retry on an observed stall).
# Refuses when a behavior package is dirty or changed since the pinned harness commit.
R=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
D=$R/wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded
PIN=031328986
BEHAVIOR="packages/reasoning packages/tools packages/llm-provider packages/runtime packages/core packages/memory packages/benchmarks/src packages/prompts packages/guardrails packages/judgment packages/verification packages/cost"
tier=$1; arm=$2; shift 2; slug=${tier//:/-}
cd "$R" || exit 3
if [ -n "$(git status --porcelain -- $BEHAVIOR | grep -v '^??')" ] || [ -n "$(git diff --name-only $PIN..HEAD -- $BEHAVIOR)" ]; then
  echo "ABORT: behavior package dirty or changed since $PIN"; git status --porcelain -- $BEHAVIOR; git diff --name-only $PIN..HEAD -- $BEHAVIOR; exit 4
fi
case "$arm" in on) export RA_ACT_OR_ANSWER=1 ;; off) unset RA_ACT_OR_ANSWER ;; *) echo "arm must be off|on"; exit 2 ;; esac
out=${OUT:-$D/results/$arm-$slug.json}; troot=${TROOT:-$R/packages/benchmarks/benchmark-traces/aoa-retry-seeded/$arm}
mkdir -p "$(dirname "$out")"
log=$D/.passes.log
echo "pass $(git rev-parse --short HEAD) tier=$tier arm=$arm RA_ACT_OR_ANSWER=${RA_ACT_OR_ANSWER:-unset} out=${out#$R/} $(date -u +%H:%M:%S)" >> "$log"
timeout 590 bun run "$D/scripts/run-h3-extra.ts" --tier "$tier" --k "${K:-3}" --seed 3000 \
  --out "$out" --trace-root "$troot" \
  --budget-sec 585 --cell-timeout-sec 180 --start-margin-sec 100 "$@" >> "$log" 2>&1
echo "exit=$?" | tee -a "$log"
grep -a -E '^\[h3\] ran=|PREFLIGHT|foreign|ABORT|error' "$log" | tail -n 2
