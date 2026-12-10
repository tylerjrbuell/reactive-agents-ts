---
type: plan
status: draft
created: 2026-12-09
tags: [comments, code-quality, root-disease, delete-comments, pilot]
---

# Comment pilot: root-disease fix queue

Source: `delete-comments` pilot on `reasoning/kernel/loop` (61 files) and `runtime/engine` (77 files), branch `chore/comment-pilot`. 844 comment lines deleted; 467 `fix_hint`s recorded on comments kept or trimmed because code could not yet say what the comment says. Each hint names a code change that would make the comment deletable. Every hint with file and line (at base `c7c69fa00`) is in [[2026-12-09-comment-root-disease-fix-queue-hints]].

Goal: agents copy what they see. Replace prose-held invariants with structure (types, one writer, one helper, a gate); then the comment goes and the pattern stays.

**Evidence caveats.** Diseases are hypotheses read from comments, not yet confirmed in code: step 1 of the method confirms each before any change. Hint counts come from a first-pass keyword match (first rule wins, so each hint is counted once); 61 of 467 matched no rule and are `unclassified` in the appendix. Items 1-3 and 6 rank high on comment-slug prevalence (e.g. `exit-gate-propose-dispose` 15, `no-harness-written-answer` 12, `whitelist-rebuild-drops-fields` 17) and on severity (they guard correctness invariants), not on hint count.

## Queue (each item = one reviewed change via the owning warden)

Owner from `bun run repo scope` on the item's files: `packages/reasoning/src/kernel/loop/**` is kernel-warden, `packages/runtime/src/engine/**` is runtime-warden. Hint split is kernel/runtime.

| # | Disease | Hints (k/r) | Evidence | Fix (boundary, not site) |
|---|---|---|---|---|
| 0 | Dead code and hacks behind justifications | 9 (6/3) | `void iterRecallContext; void iterRecallSkills;` in `loop/turn-operations.ts`; `detectCompletionGaps` re-exported from `react-kernel.ts` (not in the package `index.ts`; one test, `tests/strategies/kernel/react-kernel.test.ts`, imports it from there; real use imports `@reactive-agents/tools`); re-exports kept for importers; issues #319 #320 #321 | Sole-caller grep, delete or wire; repoint the test to `@reactive-agents/tools`; close #319-#321 with code |
| 1 | Run-ending and answer ownership policed by prose | 16 (15/1) | slugs above plus `single-output-writer`, `answer-release-gate`; hints: route through `commitDeliverable`, ban other writers, `proposeHarnessExit` typed so the gate accepts `proposedBy: "harness"` | One typed writer; `ExitProposal.proposedBy` a closed union; extend `check-termination-paths` (confirm it does not already cover the writers) instead of comments |
| 2 | Result rebuilt by whitelist, drops fields | 8 (2/6) | `whitelist-rebuild-drops-fields`; hints: derive via `Pick`/`Omit` of `TaskResult.metadata`, shared type so the compiler enforces forwarding | Derive the rebuilt type from its source; one place to add a field. **Confirm where the 17 sites live before assigning** (engine vs kernel) |
| 3 | Run-scoped state forwarded by hand | 14 (6/8) | `carryRunScopedSeeds`; loose `planBudget*` fields; "ride the typed extension slot"; steering dropped across passes (#319) | One run-scoped object on the pass scope; compiler enforces carry. May merge with #319 |
| 4 | Untyped metadata and casts | 57 (18/39) | `ctx.metadata` bag, `as unknown as Error`, branded `SerializedKernelState` (3), typed accessor instead of cast, `relevantTools` coupled to `hasClassification` | Type `ExecutionContext.metadata`; branded types; type guards replace casts. Cast-ceiling gate already ratchets this |
| 5 | Booleans and null mixing states | 60 (24/36) | `grounded` conflates not-grounded and not-checked; `null`/`undefined` returns; `{ended:false}\|{ended:true,outcome}` (3) | Discriminated unions at the producer (`'grounded'\|'ungrounded'\|'not-evaluated'`); exhaustive switch in consumers |
| 6 | Spend and cost semantics repeated | 7 (5/2) | `run-budget-spend-only-when-armed`, `run-cost-finalized-split`, `in-flight-call-cost-lower-bound` | One cost-meter module owns arming, in-flight lower bound, finalize (`spendLowerBound` pair `{usd, complete}`) |
| 7 | Same logic at two sites | 48 (20/28) | `run()` vs `runStream()` parity (one shared `createRun`), `persistPause(kind)`, `kernelToolVisibilityParams(config)`, `commitSynthesis`, `bindSteeringEvents` stream param, `forbiddenToolsOf(config)` | Extract once, import at both sites; parity test only where two entry points remain |
| 8 | Mutated threaded counters | 6 (5/1) | "return updated counters, keep args immutable" (`StallStepResult`), "return markers instead of mutating `ctx.metadata`" | Pure step returns the delta; caller folds |
| 9 | Swallowed errors, silent fallbacks | 7 (0/7) | `emitErrorSwallowed` instead of empty catch, `Effect.once` | Use the existing sink helper everywhere |
| 10 | Rationale in the wrong home | 43 (27/16) | JSDoc on type/field/function; `authorityOf` table (4 sites share one rationale) | Move to the declaration once; delete site comments |
| 11 | Names that need a comment | 65 (36/29) | `rename X`, named predicate, named constant (`MIN_FILTERED_TOOLS = 2`, `isStreakBreaker`) | Mechanical rename sweep, last, batched per package |
| 12 | Behavior pinned only by prose | 66 (35/31) | "test pinning ..." | Write the test, delete the comment; fold into the owning disease change, never standalone |
| - | Unclassified | 61 (24/37) | no keyword match | Human triage into 0-12 before dispatch |

Sum is 467. Items 5 and 4 are separate buckets (first-match), not nested.

Rule: 2nd instance of a defect class means fix the boundary, not the 3rd site. Items 8, 9, 11 are small and ride with whichever disease touches the same file.

**Order:** 0, then 1, 2, 3 (correctness-bearing, same files as most TRIM comments), then 6, then 4, 5, 7 (bulk typing and dedup, biggest by hint count but each is low-risk once the boundaries above are fixed), then 8-12.

## Status (updated 2026-12-10)

| Item | State | Commit | Notes |
|---|---|---|---|
| 0 | done | `2f2edbf33` | Dead recall capture and re-export removed. `runPerIterRecall` still called for effect; its seam returns values nothing reads (follow-up: trace and remove) |
| 1 | done | `65c2bc543` | Confirmed: the field is `KernelState.output` (no `state.answer`); `commitDeliverable` was already the sole non-null writer, ungated. Added `check-output-writers` and a pin test. The `proposedBy` hint was already done (`ExitProposer` is closed) |
| 2 | done (2a, 2b) | `2f9b5a8d3`, `1dfb96eb8` | Schema declares the 15 emitted keys; engine decodes from one table. Follow-ups: `runtime/src/types.ts` `reasoningResult` still hand-mirrors the metadata (size-pinned file); `failure-cause.ts` casts; schema `terminatedBy`/`selectedStrategy` are literal unions but runtime values are arbitrary strings (no decode path found, so no behavior change; fix the schema type) |
| 3 | done | `322bddbe6` | Carry set unchanged; pin classifies all 83 `KernelMeta` keys. Open: `runner.ts` seed side does not yet adopt the shared lists (other session has uncommitted edits there); `numCtxHighWater` is run-scoped but not carried (owner call); `planBudget*` grouping not done (check public options shape first); #319 needs the owner (behavior change) |
| 6 | mostly already fixed | `750289d97` | `CostSum`, `run-budget-arm.ts`, `finalize/run-cost.ts` already own the rules. Residual `costComplete` spread replaced by `costCompleteField`. Deferred: `builder/build-effect/child-spend-probe.ts` (other session's dir); `StrictCallArgs` `spendUsd`+`spendComplete` pair -> `spend: CostSum` (reasoning side) |
| 4 | partly done | `1987137eb`, `6cdd94a7a`, `7bb6ad2d0`, `4b6ec61eb`, `38696409c` | 25 engine casts and 28 `KernelMeta` casts removed (tsc proved none necessary); `TerminalExtraMeta` enforces "no terminatedBy". Left: `entropy/trajectory/controllerDecisions as TerminationContext[...]` in `evaluate-think-termination.ts`; `BudgetLimits` vs `RunBudgetLimits` casts (real type gap); 5 deliberate boundary casts |
| 5 | partly done | `399f73e9a`, `2c4293d70` | `grounded` is `grounded\|ungrounded\|not-evaluated`. `ExtractObjectOutput` union dropped (needs `turn-schema.ts` and consumer logic change; low value). Other union hints change consumers: owner call |
| 7 | partly done | `ee9d0bc4d`, `8393faf68` | One pause-row writer; one `maxIterationsOf`. Left: `act/guard.ts` local `DEFAULT_MAX_ITERATIONS` copy and `react-kernel.ts` `input.maxIterations ?? 10`; `publishNewLedgerEntries` in `runner.ts` (pinned, other session's edits) |
| 8-12 | not started | | most are naming, JSDoc-home, test-pin rows; ride with the owning change |

Owner-call list (behavior or public shape changes, not done): #319 steering across passes; carry `meta.numCtxHighWater` over a strategy switch; structured claim items (changes persisted `exitGate.outstanding`); exit-gate `modelDenialsSpent`/`answerTurnGiven` derived from history; `planBudget*` grouping (check public options shape); Option/null return rewrites and required-field changes in runtime engine (about a dozen rows, listed in the runtime triage).

Docs metrics sync for the new test files is pending owner approval.

## Handed to the unified program (2026-12-10)

Owner directive: the comment-campaign session stops after structured claim items; the unified-program session (Overhaul Program) owns everything below so two sessions do not diverge. Branch `chore/comment-pilot` (tip: the structured-claim commit) carries all landed work; it is unpushed and unmerged.

Landed since the table above, owner-approved: #319 steering across passes (`74a83310d`, docs `d791cf9de`); `numCtxHighWater` carried on strategy switch (`c5dc60393`); structured claim items (`37bc0c400`: optional `exitGate.outstandingClaims`, claim rule no longer parses strings; a correction record persisted before it yields no standing claims on resume).

Remaining, in order:

1. **Exit-gate inputs from history: dropped 2026-12-10, already true.** The single production caller in `exit-gate.ts` derives both values from history (`answerTurnGiven` from `metadata.exitGate.answerTurnAt` and `answerTurnReaskDue`, `modelDenialsSpent` from `modelDenialsSpent(history)`); `disposeExit` is a pure function that receives them, and `disposeStrategyExit` passes neither. No caller flag is left to remove. Original item: **Exit-gate inputs from history (owner-approved, not started).** Derive `modelDenialsSpent` and `answerTurnGiven` from history in `exit-gate.ts` and the iterate seams instead of caller flags. May touch `runner.ts` (LOC-pinned, content-anchored); mind `check-termination-paths`. Needs a changeset. Rebase on dev's bounded answer-turn re-ask (`d7fa7e18e`, already merged into the pilot).
2. **Merge decision (owner).** Pilot into `dev` now, after item 1, or after the 0.21.0 tag. Merging forces a rerun of `bun run release:dry 0.21.0`. Run `bun run repo ci` on the pilot tip first (last full green: `9c3fb6f01`). On conflict take dev's `Planning-Index.md` and `.agents/MEMORY.md`. #320 (hooks ignore skip) waits for this merge.
3. **Comment campaign tail.** Reword the 118 TRIM comments (kernel/loop, runtime/engine); sweep `reasoning/kernel/capabilities`, then `strategies`, with the strict recheck, and extend `COMMENT_BASELINE` per subtree; ~20-25 ADRs in `wiki/Decisions/` last. Pipeline scripts were scratchpad-only (not durable): rebuild from `.agents/skills/delete-comments`.
4. **Runtime and kernel follow-ups.** `runtime/src/types.ts` `reasoningResult` mirror; `failure-cause.ts` casts; `act/guard.ts` local `DEFAULT_MAX_ITERATIONS`; `react-kernel.ts` `input.maxIterations ?? 10`; `StrictCallArgs` `spendUsd`+`spendComplete` to `spend: CostSum`; `child-spend-probe.ts` costComplete spread; `evaluate-think-termination.ts` TerminationContext casts; unused `runPerIterRecall` seam values; `BudgetLimits` vs `RunBudgetLimits` casts.
5. **Still owner-call, not approved:** `planBudget*` grouping; runtime Option/null and required-field rewrites; other union rows in item 5.
6. **Housekeeping.** Docs metrics sync for the new seam tests (owner approval pending). Comment on and close #319 once the branch lands; #321 (`iterateUntil`) unworked. Release callouts: file-read numbered-lines default, openai SDK ^4 to ^7, optional `zod-to-json-schema` peer, `max_tokens` stop reason, http-only proxies, charter opt-in, `cacheTtl`.

## Method per item

1. Confirm the disease in code (2-3 call sites, quoted). If not real, drop the item and record why.
2. Zero-token spike: count sites; write the pinning test or type first.
3. MissionBrief to the owning warden (`.agents/skills/mission-brief`); one disease per brief, <=5 key tasks, paths narrowed to the sites.
4. Parent verifies: `bun run repo verify <pkg-dir>`, runtime tests after any reasoning/tools change, `bun run repo check --all`.
5. Delete the now-redundant comments in the same change; lower `COMMENT_BASELINE` entries and file-size ceilings.
6. Advisor reviews each item's design before dispatch (owner directive for this campaign).

## Decision records (not fixes)

~427 decision slugs survive in comments. After items 1-7 land, regroup survivors into ~20-25 ADRs in `wiki/Decisions/`, one per why code still cannot show; index each in the Decision Index. No ADR for a comment a fix above will delete.

## Constraints

- A disease that is a real bug changes behavior: changeset plus owner call before it lands.
- `chore/comment-pilot` does not merge to `dev` before the 0.21.0 tag unless the owner says so (then rerun `bun run release:dry 0.21.0`).
- Leave alone (not this campaign's): `apps/cortex/server/*`, pending `wiki/*` edits by others, `.agents/MEMORY.md`, `.changeset/cortex-allowlist-manage-agents.md`.

## Open before dispatch

- Does `check-termination-paths` already cover "no other writer of `state.answer`"? (item 1)
- Item 3 and #319 may be one change.
- The 118 TRIM comments (dangling fragments) are not in this queue; reword them after items 1-3, which change the same lines.
