#!/usr/bin/env bash
# One foreground H3 pass (<= 590 s) for one (tier, arm). Resumable: re-run until remaining=0.
#   BENCH_WT=<bench worktree> pass.sh <qwen3:4b|cogito:8b|gemma4:e4b|qwen3:14b> <off|aa|aoa|ftt|prefetch|recall|bundle> [extra run-h3 args]
# Code runs from the pinned bench worktree (bun run packages/benchmarks/src/bench-worktree.ts --sha <sha>);
# the command runs from the main checkout root so bun loads .env. run-h3 records the worktree's SHA per cell.
# Arms (each mechanism alone, then all four; every other RA_* switch of the four unset):
#   off      none of the four
#   aa       none of the four, second copy of off (A/A: decode-noise rate for --decode-noise-rate)
#   aoa      RA_ACT_OR_ANSWER=adaptive        (activity key guard:act-or-answer:)
#   ftt      RA_FINAL_TURN_THINKING=adaptive  (guard:final_turn_thinking:)
#   prefetch RA_INPUT_PREFETCH=1              (guard:input-prefetch:)
#   recall   RA_RECALL_FROM_START=1           (guard:recall-from-start:)
#   bundle   all four
# Seed base 8000 (held out: the predicates were designed on seeds 1000..6000).
# Refuses when the bench worktree is missing, not at BENCH_SHA, or dirty.
R=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
D=$R/wiki/Research/Ablations/2026-12-02-adaptive-mechanisms
: "${BENCH_WT:?set BENCH_WT to the bench worktree path}"
tier=$1; arm=$2; shift 2; slug=${tier//:/-}
# bundle2 = bundle at the prefetch all-or-nothing fix (018282f0e), from its own bench worktree.
if [ "$arm" = "bundle2" ]; then BENCH_WT=${BENCH_WT2:?set BENCH_WT2}; BENCH_SHA=${BENCH_SHA2:?set BENCH_SHA2}; fi
# release = the v0.20.0 release candidate with no RA_* flag set: final-turn thinking and input
# prefetch on by default (7ff358438), act-or-answer and recall-from-start off. From BENCH_WT3.
if [ "$arm" = "release" ]; then BENCH_WT=${BENCH_WT3:?set BENCH_WT3}; BENCH_SHA=${BENCH_SHA3:?set BENCH_SHA3}; fi
[ -f "$BENCH_WT/packages/benchmarks/src/h3/run-h3.ts" ] || { echo "ABORT: no run-h3.ts in $BENCH_WT"; exit 4; }
if [ -n "${BENCH_SHA:-}" ] && [ "$(git -C "$BENCH_WT" rev-parse HEAD)" != "$(git -C "$BENCH_WT" rev-parse "$BENCH_SHA")" ]; then
  echo "ABORT: bench worktree not at $BENCH_SHA"; exit 4
fi
if [ -n "$(git -C "$BENCH_WT" status --porcelain -- packages | grep -v '^??')" ]; then
  echo "ABORT: bench worktree has edits"; git -C "$BENCH_WT" status --porcelain -- packages; exit 4
fi
cd "$R" || exit 3
unset RA_ACT_OR_ANSWER RA_FINAL_TURN_THINKING RA_INPUT_PREFETCH RA_RECALL_FROM_START
case "$arm" in
  off|aa|release) ;;
  aoa) export RA_ACT_OR_ANSWER=adaptive ;;
  ftt) export RA_FINAL_TURN_THINKING=adaptive ;;
  prefetch) export RA_INPUT_PREFETCH=1 ;;
  recall) export RA_RECALL_FROM_START=1 ;;
  bundle|bundle2) export RA_ACT_OR_ANSWER=adaptive RA_FINAL_TURN_THINKING=adaptive RA_INPUT_PREFETCH=1 RA_RECALL_FROM_START=1 ;;
  *) echo "arm must be off|aa|aoa|ftt|prefetch|recall|bundle"; exit 2 ;;
esac
out=${OUT:-$D/results/$arm-$slug.json}; troot=${TROOT:-$R/packages/benchmarks/benchmark-traces/adaptive-mech/$arm}
mkdir -p "$(dirname "$out")"
log=$D/.passes.log
start=$(( $(wc -l < "$log" 2>/dev/null || echo 0) + 1 ))
echo "pass $(git -C "$BENCH_WT" rev-parse --short HEAD) tier=$tier arm=$arm flags=$(env | grep -E '^RA_(ACT_OR_ANSWER|FINAL_TURN_THINKING|INPUT_PREFETCH|RECALL_FROM_START)=' | sort | tr '\n' ' ')out=${out#$R/} $(date -u +%H:%M:%S)" >> "$log"
timeout 590 bun run "$BENCH_WT/packages/benchmarks/src/h3/run-h3.ts" --tier "$tier" --k "${K:-3}" --seed 8000 \
  --out "$out" --trace-root "$troot" \
  --budget-sec 585 --cell-timeout-sec 180 --start-margin-sec ${MARGIN:-190} "$@" >> "$log" 2>&1
echo "exit=$?" | tee -a "$log"
tail -n +"$start" "$log" | grep -a -E '^\[h3\] ran=|PREFLIGHT|foreign|ABORT|error|connection|holder' | tail -n 3
