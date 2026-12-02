#!/usr/bin/env bash
# pass.sh run from a clean detached worktree at the pin, for passes 7+.
# Why: at pass 7 the main checkout had uncommitted edits in reasoning, llm-provider,
# reactive-intelligence and benchmarks/src (another session's work), so pass.sh refused.
# The worktree (WT, default ~/.cache/ra-claim-correction/pin) is at 0c1ec0a8a with its own
# bun install and dist build; its reasoning dist hash equals the one passes 1-5 ran.
# Results and traces still land in the main checkout's report dir and trace root.
R=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
D=$R/wiki/Research/Harness-Reports/2026-12-02-h3-claim-correction
WT=${WT:-$HOME/.cache/ra-claim-correction/pin}
PIN=0c1ec0a8a
BEHAVIOR="packages/reasoning packages/tools packages/llm-provider packages/runtime packages/core packages/memory packages/benchmarks/src packages/prompts packages/guardrails packages/judgment packages/verification packages/cost packages/reactive-intelligence"
cd "$WT" || exit 3
if [ "$(git rev-parse --short=9 HEAD)" != "$PIN" ] || [ -n "$(git status --porcelain -- $BEHAVIOR | grep -v '^??')" ]; then
  echo "ABORT: worktree not clean at $PIN"; exit 4
fi
mkdir -p "$WT/wiki/Research/Harness-Reports/2026-12-02-h3-claim-correction/scripts"
cp "$D/scripts/run-h3-extra.ts" "$WT/wiki/Research/Harness-Reports/2026-12-02-h3-claim-correction/scripts/"
log=$D/.passes.log
echo "pass (worktree) at $(git rev-parse --short HEAD) $(date -u +%H:%M:%S)" >> "$log"
timeout 590 bun run "$WT/wiki/Research/Harness-Reports/2026-12-02-h3-claim-correction/scripts/run-h3-extra.ts" \
  --tier gemma4:e4b,cogito:8b,qwen3:14b --k 5 --seed 5000 \
  --task rw-7,rw-6,h3-required-tools,h3-todo-heavy \
  --out "$D/results.json" --trace-root "$R/packages/benchmarks/benchmark-traces/h3-claim-correction" \
  --budget-sec 560 --cell-timeout-sec 180 --start-margin-sec 190 >> "$log" 2>&1
echo "exit=$?" | tee -a "$log"
grep -a -E '^\[h3\]|PREFLIGHT|foreign|ABORT|error' "$log" | tail -n 3
