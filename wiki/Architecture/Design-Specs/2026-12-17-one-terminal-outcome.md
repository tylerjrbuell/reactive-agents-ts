---
type: design-spec
status: proposed
created: 2026-12-17
tags: [convergence, terminal-outcome, receipt, run-stream, a2a, cancellation, step-2, c7]
---

# Step 2, one terminal outcome: design

**Scope.** Design only; no code changes here. This closes the residue of
[[../Specs/09-UNIFIED-PROGRAM|09]] §6.2 (terminal truth is rebuilt, not read) and §6.3 (the
stream producer is detached from its caller), plus #383 (A2A `tasks/cancel` does not stop the
executor). Inputs: 09 §6.2, §6.3 and §7 Step 2; the #385 fork-daemon audit; #386 (background
work joined before an agent's layers close, merged).

**Citations.** Every `file:line` below was read at `dev` commit `3fb7536e5` (2026-12-17).
Line numbers drift; the function names are the stable anchor.

**Terms.** Ratified ontology ([[2026-12-01-reactive-agents-ontology]]). "Read" means a reader
takes a field from the kernel's record; this doc does not say "projection" for it, because the
ontology reserves projection for prompt building (`project()`). "Exit gate" is the run-ending
verify gate. "Background work" is the #386 term; the run itself is not background work.

---

## 1. The finding in one paragraph

The kernel already mints one reconciled outcome per strategy result (`TerminalOutcome`,
`packages/reasoning/src/kernel/state/terminal-outcome.ts:65`, written by `finalizeStrategyResult`
at `kernel/capabilities/sense/finalize-result.ts:812`). The runtime folds its own authority into
it once (`engine/finalize/run-finalize.ts:213-217`, `foldRuntimeAuthority`). But only the
`AgentCompleted` event carries that folded outcome. `run()`, `runStream()` and the trust receipt
do not read it. They rebuild tool calls, deliverables, goal-achieved and interventions from
`reasoningSteps` and the ledger, and they recompile the run contract from task text. So the
public result and the event can disagree, and the receipt can grade deliverables against a
different contract than the one the kernel judged.

## 2. Current call map

### 2.1 Outcome: where each public field comes from

| Reader | Site | What it does today |
|---|---|---|
| `run()` | `packages/runtime/src/agent/run-task-effect.ts:332` | `deriveTaskOutcome(r, buildOutcomeCtx(...))`: rebuilds deliverables, goalAchieved, toolCalls, receipt. |
| `run()` | `agent/run-task-effect.ts:289` | `deriveMetadataToolCalls(reasoningSteps)`: `metadata.toolCalls` from action steps. **Not named in 09 §6.2.** |
| `run()` | `agent/run-task-effect.ts:360` (`terminalOutcomeFields`) | success, terminatedBy, `outcome` from `TaskResult` fields. |
| `runStream()` | `packages/runtime/src/engine/execute-stream.ts:568` | Same `deriveTaskOutcome` call with its own ctx (no fork lineage, no recovered effects). |
| `runStream()` | `engine/execute-stream.ts:592` | `deriveMetadataToolCalls` again, for `StreamCompleted.metadata.toolCalls`. |
| shared | `engine/finalize/derive-outcome.ts:99` (`deriveTaskOutcome`) | Calls the four helpers below, then `computeTrustReceipt`. |
| shared | `derive-outcome.ts:127` → `builder/helpers.ts:180` (`deriveReceiptDeliverables`) | **Recompiles the run contract from task text** (`helpers.ts:196`, `compileRunContract`), then `computeDeliverableReport` over `reasoningSteps` + ledger artifacts (`helpers.ts:206`). |
| shared | `derive-outcome.ts:140` → `helpers.ts:101` (`resolveGoalAchieved`) | `terminatedBy` heuristic, downgraded by any missing deliverable. Ignores the kernel's `status`, `verdict` and `answerSatisfied`. |
| shared | `derive-outcome.ts:142` → `helpers.ts:272` (`deriveReceiptToolCalls`) | Ledger first (`deriveFromLedger`, `helpers.ts:310`), then the **step-scan fallback** `deriveFromSteps` (`helpers.ts:293` → `:339`), then `receiptToolCalls`. |
| shared | `derive-outcome.ts:148` (`deriveInterventionsFromSteps`, core) | Interventions rebuilt from `reasoningSteps`. **Not named in 09 §6.2.** |
| event only | `engine/finalize/run-finalize.ts:213-217` | `readTerminalOutcome` + `foldRuntimeAuthority` → `AgentCompleted.outcome`. The one place the reconciled outcome is read for a public surface. |
| veto only | `engine/execute-success-invariants.ts:186` | `readTerminalOutcome` as an extra success veto. |
| reader | `engine/finalize/terminal-outcome-read.ts:54` | The single validated read of `metadata.extensions.terminalOutcome`. |

### 2.2 The run contract is compiled three times

| Site | Input |
|---|---|
| `packages/reasoning/src/kernel/loop/runner.ts:401` | `effectiveInput.seedRunContract ?? compileRunContract(task, …)` (a pass may be seeded by an earlier pass, e.g. plan-execute). |
| `kernel/capabilities/sense/finalize-result.ts:173` | Recompiled from `taskContract.prompt` for `judgeContractSatisfied`. |
| `packages/runtime/src/builder/helpers.ts:196` | Recompiled from the raw task text for the receipt's deliverables. |

**Finding (not in 09):** when a pass runs on a seeded contract, or the chat current-turn text
narrows the contract (`finalize-result.ts:177`), the receipt's deliverables come from a
contract the kernel did not judge. Whether any shipped path produces a different deliverable
list today: UNVERIFIED. Slice 3's parity test answers it.

### 2.3 Stream producer (09 §6.3)

| Site | What |
|---|---|
| `packages/runtime/src/reactive-agent.ts:1184` | `runtime.runPromise(engine.executeStream(task, …))`: the effect that builds the stream finishes here, before anything is consumed. |
| `engine/execute-stream.ts:182` | `startRun({ …, childrenOutliveEffect: true })`: the run scope ends when that effect returns, so child agents are closed by the producer instead. |
| `engine/execute-stream.ts:526`, `:825` | `producerFiber = execute(task).pipe(…, Effect.forkDaemon)`: the run itself, detached from every scope. |
| `engine/execute-stream.ts:844-873` | Abort listener on `runController.signal`: `Fiber.interrupt(producerFiber)`, durable `interrupt(...)`, `releaseActive`, `runTerminal.publishIfOpen`. The only thing that stops the run early. |
| `packages/runtime/src/agent/stream-pump.ts:71` | Consumer fiber (`runtime.runFork`) drains the stream; interrupting it does not reach the producer. |
| `reactive-agent.ts` `_runStreamImpl` `finally` | Forces `terminate()` when the caller abandons the generator, to reach the producer through the controller. |

So stopping a stream works only through the run controller. An `executeStream` caller with no
`runController` that stops consuming leaves the producer running to completion (tokens, tools,
side effects). `packages/runtime/tests/stream-terminate-no-further-calls.test.ts` stays green
either way, because it goes through the controller.

### 2.4 A2A cancel (#383)

| Site | What |
|---|---|
| `packages/a2a/src/server/task-handler.ts:117` | Non-blocking `message/send`: `Effect.forkDaemon(runToCompletion)`; the fiber handle is dropped. |
| `packages/a2a/src/server/a2a-server.ts:65` | `cancelTask`: rejects terminal states, writes `canceled`. No fiber lookup. |
| `packages/a2a/src/server/http-server.ts:121`, `:196` | `createTaskHandler(server, executor)`; `tasks/cancel` calls `server.cancelTask` directly, so the handler that forked the fiber is never told. |
| `packages/runtime/src/agent/serve-facade.ts:351-352` | `a2aExecutor`: `Effect.tryPromise({ try: () => run(input, { taskId }) })`. **No signal is passed**, so even an interrupted executor fiber would leave `run()` going. |
| `reactive-agent.ts:746` | `run()` already honors `options.signal` (`runAbortSignal`, `armAbortTerminal`). |

**Finding (not in #383):** the A2A fix needs two lanes. Interrupting the fiber in `packages/a2a`
without forwarding the abort signal in `serve-facade.ts` only abandons the promise; the run
keeps going.

## 3. Target design

### 3.1 One terminal outcome, read by every surface

**Rule.** The runtime folds its authority into the kernel's `TerminalOutcome` once, in run
finalization, and attaches the result to the `TaskResult`. `run()`, `runStream()`, the receipt
and `AgentCompleted` all read that one record. Nothing downstream recompiles the run contract
or scans `reasoningSteps` for outcome facts.

**What the kernel record must add** (it has none of these today):

| Field | Producer | Why the kernel, not the runtime |
|---|---|---|
| `deliverables: readonly DeliverableReceipt[] \| null` | `finalizeStrategyResult`, from the contract the pass actually ran with (`runner.ts:401`) via `computeDeliverableReport` (`reasoning/src/kernel/contract/deliverable-report.ts:53`) | Removes the third contract compile and the divergence in §2.2. |
| `toolCalls: readonly { name; ok; target? }[]` | `finalizeStrategyResult`, from the run ledger (the same rule as today's `deriveFromLedger`, moved, child entries excluded) | The ledger is the kernel's record; the receipt reads it instead of choosing between ledger and steps. |
| `interventions` | `finalizeStrategyResult` (same rule as `deriveInterventionsFromSteps`, moved) | One reader of steps, at the kernel boundary, instead of one per surface. |

`goalAchieved` stays derived (Golden Rule 5: compute what can be computed) but from the record:
a pure function of `terminatedBy` and `deliverables` (today's rule; it does not read `status`),
defined once next to `readTerminalOutcome`. Slice 3 first pins it value-identical to today's `resolveGoalAchieved`
on every fixture (§5). Switching it to read `verdict`/`answerSatisfied` would change a public
value, so it is **not** part of this design; it needs its own owner decision and changeset.

**Facts that stay runtime-sourced.** These are written after the kernel's record exists, so the
runtime remains their one owner and the receipt keeps reading them from the runtime:
`success` after the runtime vetoes (`execute-success-invariants.ts`), `verifierVerdict` from the
result-boundary verification (`engine/execute-result-assembly.ts:301-303`), `replayed` (cache
hit), the shipped `output`, model id, config hash, fork lineage and recovered effects. The
kernel grades answer-section deliverables against the kernel's output; if a runtime stage after
the kernel changes the output (output guardrails, output schema), the two can differ. S3 adds a
parity check for that case (T9) and stops if it finds a difference (§6).

**Type changes.** `ReconciledOutcome` is derived from `AgentCompleted["outcome"]` in core
(`terminal-outcome-read.ts:10`), so the new fields are additive optional fields on the core
event type (core-warden), the kernel type (kernel-warden) and the runtime reader (runtime-warden).
`readTerminalOutcome` drops a malformed field without voiding the outcome, as it does today.

**Readers after the change.**

- `run-finalize.ts` computes `reconciled = foldRuntimeAuthority(readTerminalOutcome(meta), …)`
  once and attaches it to the `TaskResult` (internal field). `AgentCompleted.outcome` reads it.
- `deriveTaskOutcome` becomes a reader: receipt `toolCalls`, `deliverables`, `interventions`
  and `goalAchieved` come from `reconciled`. It keeps the parts that are not outcome facts
  (model id, config hash, fork lineage, recovered effects, paused-run suppression).
- `metadata.toolCalls` (`deriveMetadataToolCalls`, two call sites) is a different shape (name,
  arguments, id) used by eval and gate scripts. It reads the ledger's tool-invocation entries
  through one helper, not steps. If the ledger lacks arguments for some path, it stays on steps
  and the doc's claim is narrowed for that field (honest-claims; see §6).
- `helpers.ts` `deriveReceiptDeliverables`, `deriveFromSteps` and the runtime `compileRunContract`
  import are deleted once no reader remains (sole-caller grep in the slice).

**Fallback (when `readTerminalOutcome` returns `undefined`).** Paths that may have no kernel
record: a semantic-cache hit (no kernel run), a failure before any `TaskResult`
(`failureOutcomeFields`), a custom kernel that skips `finalizeStrategyResult`, a malformed slot.
The `direct` strategy's path is UNVERIFIED. Design: those paths get a receipt with no tool
calls, no deliverables and `goalAchieved: null`, plus `replayed: true` on a cache hit (as
today, `cache-hit-receipt-honesty.test.ts`). No step scan. If the counting spike in slice 3
finds a shipped strategy path with no record, the slice fixes the strategy to mint one through
`finalizeStrategyResult` (AGENTS.md pitfall 12: outcome logic goes in the shared terminal path);
it does not keep a runtime fallback. Until then, 09 §6.2 may not claim "one outcome" for that path.

**Ontology note (not fixed here).** The ontology says a run has one outcome among "success,
partial, failed, aborted"; the code's `TerminalOutcome.status` is `completed | partial |
abstained | failed`, and `AgentResult.outcome` is `success | partial | failed | abstained`.
Neither has `aborted`. Flagged for the ontology owner; this design coins no new term.

### 3.2 The stream producer becomes a scoped fork owned by the run

**Rule.** The producer is forked into a scope that belongs to the stream, so the run ends with
its consumer. Closing the stream for any reason (caller abandon, consumer interrupt, abort,
agent dispose) interrupts the producer; a natural end waits for the producer's tail.

**Shape.** `executeStream` returns `Stream.unwrapScoped(Effect.gen(...))` (effect 3.22.4:
`Stream.unwrapScoped`, `Effect.forkScoped`). Inside, under the same `startRun` run scope:

1. Build the queue, subscriptions and controller wiring (unchanged).
2. `producer = yield* execute(task).pipe(…tail…, Effect.forkScoped)`, replacing `forkDaemon`.
3. Interrupt-side cleanup moves from the abort listener into the producer's own
   `Effect.onInterrupt`: durable `interrupt("user-stopped" | requested reason)`,
   `releaseActive()`, `runTerminal.publishIfOpen`. It runs **only if the terminal event has not
   yet been offered** (a run-local flag set at the offer; today's listener uses
   `Fiber.poll(producerFiber)` for the same guard). `markControlApplied("terminate")` runs only
   when a terminate was actually requested on the controller. The listener shrinks to
   "abort ⇒ interrupt the producer".
4. Once the terminal event is offered, the rest of the producer's tail (`runTerminal.settle`,
   `releaseActive`, `unbindSteering`, `runChildren.close()`) is uninterruptible, and the stream
   `Fiber.await`s the producer before it ends. A caller that breaks out of `for await` right
   after `StreamCompleted` (the common pattern) closes the scope while the tail runs; the tail
   still completes, and no terminate cleanup fires on a run that already finished.
5. `childrenOutliveEffect: true` goes away: the run scope now lives as long as the producer.

This is not #386 background work: the producer is the run, and #386's registry is per agent
and joins at `dispose()`. A run is interrupted with its stream; background work outlives the
run on purpose.

**Risks the slice must check (not assumed):**

1. **Start becomes lazy.** `unwrapScoped` runs at consume time. `onRunId` (`execute-stream.ts:468`),
   `activeRuns.register` (`:510`) and `steerableRuns.register` (`:515`) would fire when the pump
   starts, not when `runPromise` returns. `_runStreamImpl` starts the pump right after
   (`reactive-agent.ts:1203`), and it is the only caller of `engine.executeStream` today
   (grep at `3fb7536e5`), so the gap is one microtask. The slice pins `onRunId` ordering with a
   test before and after. If eager start is required, the alternative is `Scope.make()` in the
   effect, `Effect.forkIn(scope)`, and a stream finalizer that closes the scope; same ownership,
   more wiring.
2. **FiberRef inheritance.** Run slots are bound by `startRun` through FiberRefs; the producer
   must still be forked inside that dynamic extent. Under `unwrapScoped` the fork runs in the
   consumer fiber, so `startRun` must wrap the scoped effect, not an outer one. Pinned by the
   existing run-slot tests (`run-stream-parity.test.ts`, `seam-agent-stream-pump.test.ts`).
3. **Durable continuation.** An aborted durable run must still be left continuable with its
   last checkpoint. The existing durable stream tests must stay green unchanged.

### 3.3 A2A `tasks/cancel` interrupts the executor

**Rule.** Every non-blocking executor fiber is held by the A2A HTTP server, keyed by task id;
`tasks/cancel` writes `canceled` first, then interrupts that fiber; the runtime's executor
turns that interrupt into an abort of `run()`.

1. **`packages/a2a`.** `A2AHttpServer` becomes `Layer.scoped` and owns a
   `FiberMap<string>` (effect `FiberMap`) for its lifetime. `createTaskHandler` is public
   (`packages/a2a/src/index.ts:5`), so it takes the map as an **optional** parameter (absent:
   today's behaviour) to stay non-breaking. With a map it replaces
   `Effect.forkDaemon(runToCompletion)` with `FiberMap.run(map, taskId)(runToCompletion)`; a
   finished fiber leaves the map by itself. The `blocking: true` path goes through the map too
   and joins its fiber, so `tasks/cancel` can reach a blocking call as well. `handleTasksCancel` calls `server.cancelTask(id)`
   (store write, unchanged, so a late completion still cannot overwrite `canceled`), then
   `FiberMap.remove(map, id)`, which interrupts. Closing the server layer interrupts every live
   executor. The map lives in the HTTP layer because that is the one place that sees both
   `message/send` and `tasks/cancel`; `A2AServer` (the store) stays fiber-free.
2. **`packages/runtime`.** `a2aExecutor` uses `Effect.tryPromise({ try: (signal) => run(input,
   { taskId, signal }) })`. Effect aborts that signal when the fiber is interrupted, and
   `run()` already turns an aborted signal into a terminate (`reactive-agent.ts:746`).

## 4. Red-on-cut tests

Each test fails if the change it guards is removed. "Red today" is the expected result on
`3fb7536e5`; each slice proves it by running the test before the fix.

| # | Test (file) | Guards | Red when cut because |
|---|---|---|---|
| T1 | `packages/runtime/tests/a2a-cancel-interrupts-run.test.ts`: test provider blocks its first call on a Deferred; `message/send` (non-blocking); `tasks/cancel`; release the Deferred; assert no second provider call and the run's terminal event is a terminate. | §3.3, both halves | Without the `FiberMap` interrupt nothing reaches the run; without the forwarded signal the interrupt abandons the promise and the run makes its next call. |
| T2 | `packages/a2a/tests/cancel-interrupts-executor.test.ts`: executor = `Effect.never` with `onInterrupt` flag; cancel; assert flag set and task stays `canceled`. | §3.3 part 1 | `forkDaemon` back: flag never set. |
| T3 | `packages/runtime/tests/stream-consumer-close-stops-producer.test.ts`: call `engine.executeStream` with **no** `runController`; consume one event; interrupt the consumer; assert no further provider call. | §3.2 | Red today: the daemon producer runs on. |
| T4 | Same file: a natural end still delivers `StreamCompleted`, runs the producer tail (`AgentStreamCompleted` published, active-run slot released) before the stream ends. | §3.2 step 4 | A scope close that interrupts on natural end cuts the tail. |
| T4b | Same file: a durable stream; the consumer breaks right after `StreamCompleted`. Assert no terminate event, durable status not `user-stopped`, `markControlApplied` not called, and the tail ran. | §3.2 steps 3-4 | Without the "terminal not yet offered" guard or the uninterruptible tail, the closing scope fires terminate cleanup on a finished run. |
| T5 | `packages/runtime/tests/stream-terminate-no-further-calls.test.ts` (existing, 2 cases) | Step 2's original red-on-cut | Stays green; not sufficient alone (it uses the controller). |
| T6 | `packages/runtime/tests/terminal-outcome-single-read.test.ts`: a strategy result whose kernel `TerminalOutcome.deliverables` differs from what a task-text recompile would give (seeded contract); assert `run().receipt.deliverables`, `StreamCompleted.receipt.deliverables` and `AgentCompleted.outcome.deliverables` are all the kernel's. | §3.1 | Any surface that still recompiles reports the other list. |
| T7 | Same file: `reasoningSteps` stripped from the result metadata after finalization; receipt `toolCalls`, `interventions`, `goalAchieved` unchanged. | §3.1 | Any remaining step scan returns empty. |
| T8 | `packages/runtime/tests/derive-outcome.test.ts`, `run-stream-parity.test.ts`, `receipt-*.test.ts`, `cache-hit-receipt-honesty.test.ts`, `abstained-outcome-classification.test.ts` (existing) | Value parity | Must stay green with no fixture edits; an edit needed to pass is a public change and stops the slice (§6). |
| T9 | `terminal-outcome-single-read.test.ts`: a run whose shipped output differs from the kernel's output (an output guardrail or output schema rewrites it) and declares an answer-section deliverable; assert the receipt's deliverables match today's grading of the shipped output. | §3.1 runtime-sourced facts | If the kernel's grading of its own output is read blindly, the deliverable flips. |

## 5. Slice plan (3 PRs)

Order: A2A first (smallest, stands alone, fixes a live defect), then the stream producer, then
the outcome read (largest, crosses three packages).

| PR | Change | Lane (owning wardens) | Red-on-cut | Changeset |
|---|---|---|---|---|
| **S1: A2A cancel stops the run** (#383) | §3.3: `FiberMap` in the HTTP layer; signal forwarded in `a2aExecutor` | gateway-warden (`packages/a2a/**`), runtime-warden (`agent/serve-facade.ts`, test) | T1, T2 | patch (a2a, runtime): canceling an A2A task now stops the agent run |
| **S2: stream producer owned by the stream** (09 §6.3) | §3.2: `unwrapScoped` + `forkScoped`; interrupt cleanup into the producer; drop `childrenOutliveEffect` | runtime-warden (`engine/execute-stream.ts`, `engine/start-run.ts` if needed, `reactive-agent.ts`, tests) | T3, T4, T4b, T5 | patch (runtime): abandoning a `runStream()` without a run controller now stops the run |
| **S3: one terminal outcome, read everywhere** (09 §6.2) | §3.1. Step 0: counting spike, zero-token: over the runtime and reasoning test corpus, count `TaskResult`s with no `terminalOutcome` and with a non-empty steps-derived but empty ledger-derived tool list; record counts in the PR. Then: add fields (core, kernel), read them (runtime), delete the rebuild helpers. | core-warden (`AgentCompleted.outcome` type), kernel-warden (`terminal-outcome.ts`, `finalize-result.ts`), runtime-warden (`derive-outcome.ts`, `run-finalize.ts`, `helpers.ts`, `run-task-effect.ts`, `execute-stream.ts`) | T6, T7, T8, T9 | patch only if T8 stays value-identical; otherwise stop (§6) |

The plan is capped at 3 PRs. If S3 proves too large to review as one PR, that is a stop and an
owner question, not a fourth slice. Each PR body carries the `## Warden coverage` table.

**#385 audit rows after this design.**

| Row | Status |
|---|---|
| `execute-stream.ts` producer (`forkDaemon`) | Closed by S2. |
| `memory-flush-dispatch.ts` flush | Closed by #386 (background work). |
| `iterate-learn-seam.ts` learning write | Closed by #386. |
| `a2a/task-handler.ts` executor | Closed by S1. |
| `execution-engine.ts:588` debrief, `run-cost.ts:165` | Joined by `dispose()` on `run()`. On `runStream()` the debrief fiber is not added to `_pendingDebriefs` (`reactive-agent.ts:330`): UNVERIFIED whether stream + immediate `dispose()` drops the persist. **Out of scope** (not a terminal-outcome fact). No issue filed; the owner decides whether to track it. |
| `run-cost.ts:156` cost publish | Settles on every exit; race with `dispose()` before publish UNVERIFIED. **Out of scope**; same disposition as the row above. |
| `human-gate.ts:473` approval callback | No correctness loss found by #385. Out of scope. |
| judgment shadows, trace prune, sandbox reaper, channel adapters, stream pump | Non-critical or scoped by construction (#385). Out of scope. |

## 6. Abort gate

- **Lift Rule: not applicable.** No slice adds a default-on harness mechanism. They remove
  detached work and duplicate derivations; nothing changes what the model sees or how a run
  decides to end. If a slice finds it must add one, it stops and goes to ablation-warden.
- **Honest claims.** 09 §6.2 is marked RESOLVED only when T6 and T7 are green and the
  sole-caller grep shows no `reasoningSteps` read on the outcome path. Any surviving fallback
  (a strategy path with no kernel record, `metadata.toolCalls` arguments) is named in 09 as
  residue, not hidden. §6.3 is marked RESOLVED only when T3 is green and `grep forkDaemon` in
  `engine/execute-stream.ts` is empty.
- **Value parity stop.** S3 stops for an owner decision if any existing receipt, `goalAchieved`
  or `outcome` fixture (T8) needs editing to pass. A changed verdict on a public result is a
  behaviour change, not a refactor. The same stop applies if T9 finds the kernel's deliverable
  grading differs from the grading of the shipped output on any path.
- **Cancellation semantics stop.** S2 stops if T4 cannot be made green without delaying the
  terminal event to the caller by more than the producer tail (no blocking work moved onto the
  hot path), if T4b shows terminate cleanup on a finished run, or if a durable stream test
  changes.
- **Retries.** Each slice gets 2 fix attempts per failing gate, then escalates.

## 7. Open questions for the owner

1. S2: lazy start under `unwrapScoped` (simpler) vs eager start with an explicit `Scope` (no
   timing change). Default: lazy, if the `onRunId` ordering test passes unchanged.
2. S3: should `goalAchieved` later move to the kernel's `verdict`/`answerSatisfied`? Out of this
   design; a public value change.
3. Ontology: add `aborted` vs `abstained` reconciliation for the run's outcome list.
