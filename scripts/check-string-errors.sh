#!/usr/bin/env bash
# Quality program — string-throw ceiling ratchet (plan Task 2).
#
# Why: 299 `new Error(` sites in packages/*/src bypass the repo's own
# Data.TaggedError convention (CODING_STANDARDS.md: "NEVER use throw";
# effect-ts-patterns: tagged errors only). A big-bang conversion is forbidden
# (public rejection identity + 129-site repo-wide instanceof exposure — 43 in
# runtime+reasoning alone — audit 2026-10-22
# item 3). The drain path is a ratchet: baseline pinned, growth FAILS, shrink
# FAILS-until-edited (deliberate ledger law, same as check-file-size.sh /
# check-orphans.sh). Every future file-touch converts its sites opportunistically
# and the number only moves down.
#
# Metric (documented honestly): raw grep count of `new Error(` in
# packages/**/src/**/*.ts excluding *.test.ts / *.spec.ts. Occurrences inside
# comments/strings are counted; accepted tradeoff (AST-walking like
# console-ceiling.test.ts is a bun-test, not a bash CI-lane script; the number
# is a DIRECTION not a target, so comment inflation is noise-free enough).
#
# Usage: bash scripts/check-string-errors.sh [SCAN_DIR]
#   SCAN_DIR  tree root holding package dirs (default: <repo>/packages).
#             The mutation test points it at a /tmp fixture tree.
#
# Rides the auto-globbed CI lane; pinned red-on-cut by
# packages/reasoning/tests/enforcement-scripts-string-errors.test.ts.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCAN_DIR="${1:-$ROOT/packages}"

# RATCHET: may only SHRINK, by deliberate edit, with the reducing PR citing the
# conversion. Captured 2026-10-22.
#
# Edit history: 299 captured (tree @ 66ca4f186+). Raised to 300 same day:
# GH #262 (08458a4f3) netted +1 SITE IN src (the durable-tool-effect observer
# failure wrapper; its other 4 new Error sites live in .test.ts files and are
# metric-exempt). Attributed deliberate raise; the gate's PR-tree check missed
# it only because the merge-chain polled checks before the rerun registered.
#
# 2026-10-23: 300 -> 287. Program Task 14 D3 tranche 1: 13 sites converted in
# @reactive-agents/trace (10 validateRationale throws -> RationaleValidationError,
# 3 recorder IO catches -> TraceStorageError; errorTag now resolves the recorder
# discriminator via its `_tag`, "Error" -> "TraceStorageError" in ErrorSwallowed
# telemetry — no consumer asserted the old string). Classification + tranche map:
# wiki/Research/Audit-Reports-2026-10-22/d3-error-site-classification.md.
# 2026-11-04: 286 -> 274. D3 tranche 2 (#285): 10 diagnose sites -> DiagnoseUsageError (6:
# 5 in cli.ts + 1 in grep.ts), GrepExpressionError (1), TraceNotFoundError (3), and
# 2 replay/load.ts sites -> ReplayLoadError. Messages byte-identical.
# 2026-11-06: 274 -> 273. withSkills() needs no paths: the paths-required throw in
# applyWithSkills is gone.
# 2026-11-10: 273 -> 266. gh/git/gws-cli wrappers deleted (folded into a scoped
# shell-execute preset); their 7 `new Error(` sites are gone.
# 2026-11-10: 266 -> 265. grep searches an invalid regex as a literal instead of
# throwing.
# 2026-11-11: 265 -> 256. Live human gate typed its approval/interaction state
# errors (5), structured-output pipeline throws StructuredOutputExtractionError (4).
# 2026-11-11: 256 -> 255. withUserInteraction() no longer requires durable runs: the
# durable-guard throw in build-agent.ts is gone.
# 2026-11-12 255->246: SHRINK from the day's typed-error work (typed Gateway/Channel/
# runtime-shim errors replaced string throw sites); ledger lowered so it cannot regrow.
# 2026-11-12 246->238: web-search failures are typed (WebSearchProviderError /
# WebSearchExhaustedError) instead of raw Error instances.
# 2026-11-15 238->237: A2A discovery failures mint the tagged DiscoveryError.
# 2026-11-17 237->236: run() boundary rejects with RunBoundaryError (runtime errors.ts).
# 2026-11-30 236->235: createToolCallResolver is total (dead throw branch deleted,
# tools resolver.ts).
STRING_ERRORS_BASELINE=235

# Task 3 twin ledger: `instanceof Error|*Error` OCCURRENCES (one line may carry
# two matches; 129 occurrences / 128 lines at capture). These are the rejection-
# identity consumers that make mass error-type conversion unsafe (audit 2026-10-22
# item 3 + the full inventory committed at wiki/Research/Audit-Reports-2026-10-22/
# instanceof-error-inventory.md). D3 converts framework-internal sites and this
# number follows; new identity-dependencies are forbidden without review.
# Captured 2026-10-22; may only SHRINK by deliberate edit, same law as above.
# 2026-11-05 129->127: plan-execute substrate S2 (step-executor analysis branch
# and single-analysis now map provider failures through run.call).
# 2026-11-06 127->126: sandbox lifecycle (docker-sandbox.ts killContainer error
# handler deleted; cleanup is an Effect.acquireUseRelease release step).
# 2026-11-06 126->125: code-execute host spawn moved to runProcessGroup
# (skills/process-group.ts); the spawn-failure catch and its identity check are gone.
# 2026-11-06 125->124: activate-skill "queued" stub replaced by
# makeActivateSkillHandler (refusals are values); its identity check is gone.
# 2026-11-10 124->121: gh/git/gws-cli wrappers deleted (folded into a scoped
# shell-execute preset); their 3 identity checks are gone.
# 2026-11-12 121->120: gateway runTask catch no longer identity-checks; an
# undelivered turn throws GatewayTurnNotDelivered (typed) so history stays clean.
# 2026-11-12 120->109: 11 runtime copies of the message-or-String idiom replaced
# by errorMessage from @reactive-agents/core.
# 2026-11-12 109->84: 25 tools copies of the message-or-String idiom replaced by
# errorMessage from @reactive-agents/core.
INSTANCEOF_BASELINE=84

# SCAN-EMPTY guard.
COUNTED="$(find "$SCAN_DIR" -path '*/src/*' -name '*.ts' ! -name '*.test.ts' \
  ! -name '*.spec.ts' -not -path '*/node_modules/*' -not -path '*/dist/*' 2>/dev/null)"
if [ -z "$COUNTED" ]; then
  echo "❌ check-string-errors: SCAN-EMPTY — no *.ts files under $SCAN_DIR — a guard that cannot fail is theater."
  exit 1
fi

COUNT=$(printf '%s\n' "$COUNTED" | xargs grep -hoE "new Error\(" 2>/dev/null | wc -l | tr -d ' ')
IO_COUNT=$(printf '%s\n' "$COUNTED" | xargs grep -hoE "instanceof (Error|[A-Za-z]*Error)" 2>/dev/null | wc -l | tr -d ' ')

FAIL=0

if [ "$COUNT" -gt "$STRING_ERRORS_BASELINE" ]; then
  echo "❌ check-string-errors: string-throw pool GREW to $COUNT (baseline $STRING_ERRORS_BASELINE). Mint a Data.TaggedError in the package's errors.ts instead — 'NEVER use throw' (CODING_STANDARDS.md)."
  FAIL=1
elif [ "$COUNT" -lt "$STRING_ERRORS_BASELINE" ]; then
  echo "❌ check-string-errors: string-throw pool SHRANK to $COUNT but the baseline is still $STRING_ERRORS_BASELINE. Update the baseline to $COUNT (the ledger may only shrink by deliberate edit) — good work, now make it visible in the ledger."
  FAIL=1
fi

if [ "$IO_COUNT" -gt "$INSTANCEOF_BASELINE" ]; then
  echo "❌ check-string-errors: instanceof pool GREW to $IO_COUNT (baseline $INSTANCEOF_BASELINE). New rejection-identity dependencies widen the Phase-2 conversion blast radius — prefer _tag dispatch or a type guard from the owning package's errors module."
  FAIL=1
elif [ "$IO_COUNT" -lt "$INSTANCEOF_BASELINE" ]; then
  echo "❌ check-string-errors: instanceof pool SHRANK to $IO_COUNT but the baseline is still $INSTANCEOF_BASELINE. Update the baseline to $IO_COUNT (the ledger may only shrink by deliberate edit) — good work, now make it visible in the ledger."
  FAIL=1
fi

if [ "$FAIL" -ne 0 ]; then
  exit 1
fi

echo "✅ check-string-errors: $COUNT string-throw sites at baseline $STRING_ERRORS_BASELINE; $IO_COUNT instanceof sites at baseline $INSTANCEOF_BASELINE."
exit 0
