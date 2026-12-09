#!/usr/bin/env bash
# Comment ratchet gate.
#
# Agents copy what they see: every comment that restates code or narrates
# history seeds more of the same. A deletion pass removed 844 such lines from
# kernel/loop and runtime/engine; this gate stops the count growing back.
#
# Counted per .ts file (tests and .d.ts excluded): lines that are `//` comments
# or non-JSDoc `/* */` block comment lines. Not counted: JSDoc `/** */`
# (public API docs), trailing comments after code, and directive lines
# (eslint-disable, @ts-expect-error, @ts-ignore, @ts-nocheck, shebang, `///`,
# ENVELOPE-EXEMPT read by check-cross-cutting.sh, istanbul / c8 ignore).
#
# Scope: packages/reasoning/src/kernel/loop and packages/runtime/src/engine.
# Ceilings live in COMMENT_BASELINE below (scripts/ may not hold data files). A
# scoped file with no entry has ceiling 0. Count above ceiling FAILS. Count
# below ceiling passes with a hint to lower the ceiling (the baseline may only
# shrink).
#
# Usage: bash scripts/check-comment-ceilings.sh [ROOT]
#   ROOT  tree root (default: repo root). Tests point it at a fixture.
# Exit: 0 if every ceiling holds; 1 on a rise or an empty scan.

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${1:-$(cd "$HERE/.." && pwd)}"
SCOPES="packages/reasoning/src/kernel/loop packages/runtime/src/engine"

# path-relative-to-ROOT:ceiling. RATCHET: values may only SHRINK. Keep NO '#'
# characters inside the array literal; the mutation test patches this block by
# regex. Captured 2026-12-09, after the comment deletion pass.
COMMENT_BASELINE=(
  "packages/reasoning/src/kernel/loop/budget-answer-turn.ts:8"
  "packages/reasoning/src/kernel/loop/budget-pre-call.ts:2"
  "packages/reasoning/src/kernel/loop/contract-outstanding.ts:23"
  "packages/reasoning/src/kernel/loop/exit-gate.ts:58"
  "packages/reasoning/src/kernel/loop/finalize.ts:12"
  "packages/reasoning/src/kernel/loop/honest-decline-exit.ts:4"
  "packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts:72"
  "packages/reasoning/src/kernel/loop/iterate-before-think-seam.ts:12"
  "packages/reasoning/src/kernel/loop/iterate-bookkeeping-refund-seam.ts:32"
  "packages/reasoning/src/kernel/loop/iterate-compute-offload-seam.ts:16"
  "packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts:44"
  "packages/reasoning/src/kernel/loop/iterate-early-stop-seam.ts:20"
  "packages/reasoning/src/kernel/loop/iterate-follow-plan-seam.ts:19"
  "packages/reasoning/src/kernel/loop/iterate-guard-seams.ts:6"
  "packages/reasoning/src/kernel/loop/iterate-input-order-seam.ts:19"
  "packages/reasoning/src/kernel/loop/iterate-learn-seam.ts:14"
  "packages/reasoning/src/kernel/loop/iterate-loop-switch-seam.ts:10"
  "packages/reasoning/src/kernel/loop/iterate-pass.ts:6"
  "packages/reasoning/src/kernel/loop/iterate-refusal-refund-seam.ts:24"
  "packages/reasoning/src/kernel/loop/iterate-run-ctl-checkpoint.ts:68"
  "packages/reasoning/src/kernel/loop/loop-stop.ts:2"
  "packages/reasoning/src/kernel/loop/model-answer-bound.ts:26"
  "packages/reasoning/src/kernel/loop/open-work.ts:96"
  "packages/reasoning/src/kernel/loop/output-assembly.ts:25"
  "packages/reasoning/src/kernel/loop/output-synthesis.ts:6"
  "packages/reasoning/src/kernel/loop/owed-call-retries.ts:13"
  "packages/reasoning/src/kernel/loop/pending-batch.ts:3"
  "packages/reasoning/src/kernel/loop/plan-budget.ts:38"
  "packages/reasoning/src/kernel/loop/react-kernel.ts:73"
  "packages/reasoning/src/kernel/loop/runner-forced-abstention-inputs.ts:48"
  "packages/reasoning/src/kernel/loop/runner-helpers/deliverable-decision.ts:4"
  "packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts:34"
  "packages/reasoning/src/kernel/loop/runner-helpers/flail-signature.ts:30"
  "packages/reasoning/src/kernel/loop/runner-helpers/grounding-block.ts:7"
  "packages/reasoning/src/kernel/loop/runner-helpers/loop-guidance.ts:10"
  "packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts:30"
  "packages/reasoning/src/kernel/loop/runner-helpers/pace-terminal.ts:30"
  "packages/reasoning/src/kernel/loop/runner-helpers/recovery-steering.ts:35"
  "packages/reasoning/src/kernel/loop/runner-helpers/signal-effect.ts:4"
  "packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts:52"
  "packages/reasoning/src/kernel/loop/runner-helpers/strategy-switch.ts:52"
  "packages/reasoning/src/kernel/loop/runner-helpers/terminal-decision.ts:12"
  "packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts:9"
  "packages/reasoning/src/kernel/loop/runner-helpers/tool-substitution.ts:5"
  "packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts:69"
  "packages/reasoning/src/kernel/loop/runner-post-loop-deliverable.ts:103"
  "packages/reasoning/src/kernel/loop/runner-resume-reentry.ts:55"
  "packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts:179"
  "packages/reasoning/src/kernel/loop/runner.ts:285"
  "packages/reasoning/src/kernel/loop/run-pass.ts:12"
  "packages/reasoning/src/kernel/loop/steering-drain.ts:11"
  "packages/reasoning/src/kernel/loop/strategy-exit-gate.ts:5"
  "packages/reasoning/src/kernel/loop/strict-call-budget.ts:2"
  "packages/reasoning/src/kernel/loop/terminal-pipeline.ts:6"
  "packages/reasoning/src/kernel/loop/terminate-reason.ts:35"
  "packages/reasoning/src/kernel/loop/terminate.ts:67"
  "packages/reasoning/src/kernel/loop/turn-guard-operations.ts:156"
  "packages/reasoning/src/kernel/loop/turn-operations.ts:93"
  "packages/reasoning/src/kernel/loop/unverified-execution-claim.ts:43"
  "packages/reasoning/src/kernel/loop/wrap-up-reserve.ts:18"
  "packages/runtime/src/engine/abstention-projection.ts:19"
  "packages/runtime/src/engine/bootstrap/skill-postprocess.ts:16"
  "packages/runtime/src/engine/bootstrap/skill-resolve.ts:2"
  "packages/runtime/src/engine/context-pressure-stream.ts:1"
  "packages/runtime/src/engine/durable-resume.ts:6"
  "packages/runtime/src/engine/execute-agent-started.ts:18"
  "packages/runtime/src/engine/execute-completion-obs.ts:9"
  "packages/runtime/src/engine/execute-event-collectors.ts:20"
  "packages/runtime/src/engine/execute-killswitch-bridge.ts:13"
  "packages/runtime/src/engine/execute-lifecycle-guard.ts:9"
  "packages/runtime/src/engine/execute-obs-wiring.ts:16"
  "packages/runtime/src/engine/execute-output-derivation.ts:2"
  "packages/runtime/src/engine/execute-output-screens.ts:23"
  "packages/runtime/src/engine/execute-result-assembly.ts:118"
  "packages/runtime/src/engine/execute-run-config.ts:15"
  "packages/runtime/src/engine/execute-run-exit.ts:2"
  "packages/runtime/src/engine/execute-stream.ts:203"
  "packages/runtime/src/engine/execute-success-invariants.ts:165"
  "packages/runtime/src/engine/execute-telemetry-notice.ts:14"
  "packages/runtime/src/engine/exportable-steps.ts:3"
  "packages/runtime/src/engine/finalize/debrief-synthesis.ts:40"
  "packages/runtime/src/engine/finalize/derive-outcome.ts:27"
  "packages/runtime/src/engine/finalize/extract-object.ts:1"
  "packages/runtime/src/engine/finalize/failure-cause.ts:3"
  "packages/runtime/src/engine/finalize/local-learning.ts:20"
  "packages/runtime/src/engine/finalize/result-verification.ts:72"
  "packages/runtime/src/engine/finalize/run-cost.ts:2"
  "packages/runtime/src/engine/finalize/run-finalize.ts:33"
  "packages/runtime/src/engine/finalize/status-authority.ts:2"
  "packages/runtime/src/engine/finalize/telemetry-emit.ts:30"
  "packages/runtime/src/engine/finalize/trace-linkage.ts:2"
  "packages/runtime/src/engine/finalize/verification-outcome.ts:2"
  "packages/runtime/src/engine/human-gate.ts:6"
  "packages/runtime/src/engine/phases/agent-loop/behavioral-contract-bridge.ts:7"
  "packages/runtime/src/engine/phases/agent-loop/cache-check.ts:7"
  "packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts:70"
  "packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts:36"
  "packages/runtime/src/engine/phases/agent-loop/reasoning-stream-logger.ts:16"
  "packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts:116"
  "packages/runtime/src/engine/phases/agent-loop/setup/calibration.ts:8"
  "packages/runtime/src/engine/phases/agent-loop/setup/classifier.ts:40"
  "packages/runtime/src/engine/phases/agent-loop/setup/pre-loop-dispatch.ts:8"
  "packages/runtime/src/engine/phases/agent-loop/setup/tool-schemas.ts:81"
  "packages/runtime/src/engine/phases/agent-loop/setup/tools-registry.ts:15"
  "packages/runtime/src/engine/phases/agent-loop/verification-quality-gate.ts:16"
  "packages/runtime/src/engine/phases/agent-loop/verification-think-retry.ts:46"
  "packages/runtime/src/engine/phases/cost-route.ts:13"
  "packages/runtime/src/engine/phases/cost-track.ts:9"
  "packages/runtime/src/engine/phases/memory-flush.ts:34"
  "packages/runtime/src/engine/phases/strategy-select.ts:7"
  "packages/runtime/src/engine/pipeline.ts:4"
  "packages/runtime/src/engine/run-budget-arm.ts:39"
  "packages/runtime/src/engine/run-envelope-config.ts:19"
  "packages/runtime/src/engine/run-interrupt.ts:2"
  "packages/runtime/src/engine/run-kernel-turns.ts:5"
  "packages/runtime/src/engine/start-run.ts:4"
  "packages/runtime/src/engine/steering-queue.ts:1"
  "packages/runtime/src/engine/stream-abort-terminal.ts:4"
  "packages/runtime/src/engine/stream-object.ts:9"
  "packages/runtime/src/engine/token-usage-stream.ts:3"
  "packages/runtime/src/engine/tool-disclosure.ts:2"
  "packages/runtime/src/engine/util.ts:97"
)

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cd "$ROOT" || exit 1

: > "$tmp/files"
for scope in $SCOPES; do
  [ -d "$scope" ] || continue
  find "$scope" -type f -name '*.ts' ! -name '*.d.ts' ! -name '*.test.ts' ! -name '*.spec.ts' \
    ! -path '*/test/*' ! -path '*/tests/*' ! -path '*/__tests__/*' >> "$tmp/files"
done
sort -o "$tmp/files" "$tmp/files"

if [ ! -s "$tmp/files" ]; then
  echo "SCAN-EMPTY: no .ts files under: $SCOPES (a check that cannot fail is theater)" >&2
  exit 1
fi

: > "$tmp/baseline"
for entry in "${COMMENT_BASELINE[@]+"${COMMENT_BASELINE[@]}"}"; do
  printf '%s\t%s\n' "${entry%:*}" "${entry##*:}" >> "$tmp/baseline"
done

# Per-file comment-line counts: "path<TAB>count" for every scanned file.
xargs awk '
function directive(s) {
  return s ~ /eslint-disable|@ts-expect-error|@ts-ignore|@ts-nocheck|ENVELOPE-EXEMPT|istanbul|c8 ignore/
}
FNR == 1 { if (NR > 1) print prev "\t" n; prev = FILENAME; n = 0; jsdoc = 0; blk = 0 }
{
  line = $0
  sub(/^[ \t]+/, "", line)
  if (jsdoc) { if (index(line, "*/")) jsdoc = 0; next }
  if (blk) {
    if (!directive(line)) n++
    if (index(line, "*/")) blk = 0
    next
  }
  if (FNR == 1 && substr(line, 1, 2) == "#!") next
  if (substr(line, 1, 3) == "/**") { if (!index(substr(line, 3), "*/")) jsdoc = 1; next }
  if (substr(line, 1, 2) == "/*") {
    if (!directive(line)) n++
    if (!index(substr(line, 3), "*/")) blk = 1
    next
  }
  if (substr(line, 1, 3) == "///") next
  if (substr(line, 1, 2) == "//" && !directive(line)) n++
}
END { print prev "\t" n }
' < "$tmp/files" > "$tmp/counts"

awk -F'\t' '
FILENAME == ARGV[1] { ceil[$1] = $2 + 0; next }
{
  seen[$1] = 1
  c = ceil[$1] + 0
  if ($2 > c) { printf "FAIL %s: %d comment lines, ceiling %d\n", $1, $2, c; bad++ }
  else if ($2 < c) { printf "hint: %s: %d < ceiling %d; lower the ceiling in scripts/comment-ceilings.json\n", $1, $2, c }
}
END {
  for (f in ceil) if (!(f in seen)) printf "hint: %s: in baseline but not scanned; remove the entry\n", f
  if (bad) { printf "%d file(s) over their comment ceiling. Delete comments that restate code or narrate history; do not raise the ceiling.\n", bad; exit 1 }
  print "comment ceilings hold"
}
' "$tmp/baseline" "$tmp/counts"
