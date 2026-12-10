---
type: research
status: draft
created: 2026-12-10
tags: [d3, outcome, run, runStream, spike]
---

# D3 spike: `run()` vs `runStream()` terminal outcome

Program item D3 (one terminal outcome). Zero-token spike on `dev` at c8adfc92e. No product code changed.
Scratch probe: `wiki/Research/Harness-Reports/2026-12-10-d3-spike/outcome-parity.spike.test.ts` (scripted provider, 11 scenarios, run + stream each; prints one `D3ROW` JSON line per scenario).

## Decision rule (stated before measuring)

A divergence counts when any user-visible terminal field differs on equal inputs. Compared: success, outcome, terminatedBy, output, error, goalAchieved, receipt verdict/confidence, abstention, status, tool calls, whether the call rejects, the terminal event tag, errorHandler calls, and the EventBus terminal events. Fields only one API owns by design (`totalCost`, `debriefRich`, `toolSummary`, `TextDelta`) are listed under "code-read" only.

## Where each path builds its outcome

Both call the same `execute(task)`, so the harness result (kernel, exit gate, finalize) is one source. They diverge only after it:

- `run()`: `agent/run-task-effect.ts:265-430` builds `AgentResult`; `reactive-agent.ts:766` applies `bareBuilderFailure` (`agent/run-contract.ts:133`); `mapRunBoundaryError` (`run-contract.ts:196`) maps rejections and fires `errorHandler`.
- `runStream()`: `engine/execute-stream.ts:525-808` builds `StreamCompleted` / `StreamError`; abort ends in `StreamCancelled`.
- Already shared (good): `deriveTaskOutcome`, `terminalOutcomeFields`, `deriveMetadataToolCalls`, `projectAbstention`, `deriveReceiptModelId` (`engine/finalize/derive-outcome.ts`).

## Results (probe run, 11 pass / 0 fail)

| Scenario | Terminal fields equal? | Difference |
|---|---|---|
| success | yes | none |
| tool failure (ends abstained) | yes | none |
| verifier reject (required tool never called, abstained) | yes | none |
| max-iterations, explicit `withReasoning` | yes | none |
| llm-error, explicit `withReasoning` | yes | none |
| budget-exceeded, explicit `withReasoning` | yes | none |
| max-iterations, bare builder | NO | D1 |
| llm-error, bare builder | NO | D1 |
| budget-exceeded, bare builder | NO | D1 |
| guard-blocked (input injection) | NO | D2 |
| abort via signal | NO | D3 |
| any run that ends `success:false` through `runStream()` | NO (bus) | D4 |

Fields compared equal in every row where both resolve: success, outcome, terminatedBy, output, error text (prefix), goalAchieved, receipt verdict/confidence, abstention, toolCalls.

## Divergences, each backed by a probe row

- **D1 bare-builder rejection.** Bare builder (no `.withReasoning()`), terminatedBy `max_iterations` / `llm_error` / `guard_stop` (budget stop reports `max_iterations`): `run()` REJECTS with `AgentRunError` and fires `withErrorHandler` (1 call); `runStream()` yields `StreamCompleted{success:false, outcome:"failed", terminatedBy, receipt failed/0.95}` and fires no handler. The error text also differs: run keeps one line (`budget_exceeded: cost $0.0900 >= costLimit $0.0800`); stream keeps the full `error` with "What was attempted" tail. Source: `reactive-agent.ts:766`, `run-contract.ts:133-151`. With `.withReasoning()` both resolve identically.
- **D2 pre-run failure shape.** Input guardrail block: `run()` rejects (`AgentRunError`, handler fires); `runStream()` yields `StreamError{cause: string}` with no `terminatedBy`, `outcome`, `success` or receipt, and no handler call. Same shape for any failure raised before a `TaskResult` exists.
- **D3 abort.** `run(input,{signal})` rejects with `AgentRunError` (cause `KillSwitchTriggeredError`) and publishes `AgentTerminated` + `AgentAborted`; `runStream` yields `StreamCancelled{reason:"Cancelled"}` and publishes `AgentAborted` but NOT `AgentTerminated`. Documented intent (`reactive-agent.ts:1093`), so it is a contract difference rather than a bug.
- **D4 bus success flag.** `AgentStreamCompleted.success` is `true` on every `StreamCompleted`, including failed runs (max-iterations, llm-error, tool-failure abstained, budget, verifier reject: all show `success=true`; only the guard-blocked `StreamError` path shows `false`). Source: `execute-stream.ts:758` hard-codes `success: true`. Consumer: `observability/src/metrics/metrics-collector.ts:253` counts `stream.completed{success=true}`, so the metric over-counts successes. This is a real bug, not a design choice.

## Code-read only (no probe, lower confidence)

- Stream calls `deriveTaskOutcome` without `isPausedRun`, `configHash`, `forkedFrom`, `effects` (run passes all four, `run-task-effect.ts:325-350`). A streamed resumed or forked run likely carries a receipt without lineage and recovered-effect evidence. Needs a durable-resume probe to confirm.
- `error` gating: run copies `r.error` whenever defined; stream only when `success===false` and string (`execute-stream.ts:610`). No scenario hit the difference.
- Stream omits `format`, `debrief`, `totalCost` (it has `toolSummary` instead). `AgentStream.collect()` rebuilds `AgentResult` from the event, so a collected stream result lacks them.
- Pause statuses use different guards (`options.durableRunId` vs `runStoreCtx`), same intent.

## Ranked minimal plan (one shared outcome path)

1. **Fix D4.** `execute-stream.ts:758`: `success: taskResult.success`. Pin: subscribe to `AgentStreamCompleted` in a failing-run stream test (promote the probe's max-iterations row). Unpinned file, no ceiling impact. Smallest, fixes a wrong metric.
2. **Extract one disposition function.** Move the bare-builder table into `engine/finalize/derive-outcome.ts` as `runDisposition(result, {enableReasoning})` returning `resolved` or `rejected(error)`. `run()` throws on `rejected` (unchanged behavior); `runStream()` reads it too and maps `rejected` to a terminal event of its choice. Pin: promote the probe as `packages/runtime/tests/seam-run-stream-outcome-parity.test.ts` over the 11 scenarios (equal-field assertion for resolved rows, explicit expected-difference assertions for D1-D3). Touches `reactive-agent.ts` (LOC-pinned 1834: net-zero or shrink only).
3. **One context builder for `deriveTaskOutcome`.** Shared `buildOutcomeCtx(deps, task, opts)` used by `run-task-effect.ts` and `execute-stream.ts`, closing the four missing ctx fields on the stream side. Probe first (durable resume through `runStream`), then pin.
4. **Make D2 structured (additive).** `StreamError` gains optional `terminatedBy` / `outcome` from the same disposition function; no break.
5. **Escalate D1 and D3 as owner decisions.** Unifying D1 either way is a public API break (run stops rejecting, or the stream starts erroring); D3 is documented. Recommendation: keep both contracts, centralize the table (step 2), and document them in one place.

## Files touched by the later mission

`engine/execute-stream.ts` (unpinned), `engine/finalize/derive-outcome.ts` (unpinned), `agent/run-task-effect.ts`, `agent/run-contract.ts`, `reactive-agent.ts` (pinned: shrink only), `execution-engine.ts` (pinned 944, probably untouched). `reasoning/src/kernel/loop/runner.ts` (pinned 796) is NOT touched: every divergence sits after `execute(task)` returns, so the kernel loop stays out of D3.

## Housekeeping for the parent

The probe file sits in the report folder as instructed; the placement guard says tests belong in a package `tests/` dir, so move or delete it before commit.
