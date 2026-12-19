# 09 — The Unified Program (Canonical North Star)

**Terms:** [[../Design-Specs/2026-12-01-reactive-agents-ontology|the Reactive Agents ontology]] (ratified 2026-12-01) is the single source for harness, kernel, strategy, gates and units of work; "Strand K — Kernel" below names the harness overhaul programme, and "kernel" elsewhere means the one reasoning loop.

**Status:** CANONICAL sequencing + convergence authority for all Reactive Agents work.
**Rewritten in place 2026-08-12** (ratification event). This replaces a 354-line
document whose last ~260 lines were a chronological amendment stack (07-22 → 07-29),
each entry partially superseding the one above it. That structure was the doc-level
instance of the disease this program exists to cure: mechanisms added beside
mechanisms until no reader reaches the bottom. History is preserved in git and in
the cited reports; nothing below is new policy except where marked **NEW 2026-08-12**.

**Amended 2026-12-16** (ratification event; owner approval, item 31): §4 refreshed to
verified state, Trains 1-3 recorded (§4.2), §6 items 6.2, 6.3, 6.4, 6.9 and 6.10
re-verified, §7 re-ranked, and the kernel-overhead comparator ruling recorded. Decision
doc: [[../../Decisions/2026-12-16-unified-program-refresh-and-rerank]].

**Supersedes:** 08's arc sequencing (§3). **Governs:** every plan, spec and decision doc.
**Do not write another north-star document. Amend this one.** Three proposals hit this
wall (2026-08-10 ×2, absorbed by
[[../../Decisions/2026-08-11-vet-and-amend-agentic-powerhouse-proposals]]).

---

## 1. The one goal

> **Reactive Agents is the canonical agentic OS whose kernel is a self-aware harness:
> every run is governed by a typed contract, evidenced in one ledger, assessed
> continuously, controlled through one plane, and rendered through one projector — and
> every capability the OS claims is proven by its own instrument before it is claimed.**

Three strands, always shipped as a slice through all three:

| Strand | What it is | Altitude |
|---|---|---|
| **K — Kernel** | Contract → Ledger → Assessment → Control → Actuators → Projector | inside the run |
| **P — Product** | OS arcs: Log+Process+Receipt ✅ → Boundary+Gate → Team → Flywheel (08 v6.0) | around the run |
| **T — Truth** | Bench + lift gate + receipts + replay — how both stay honest | above both |

K makes agents capable. P makes them governable. T keeps both honest.

## 2. Program invariants (law — unchanged)

- **One owner module + one grep-able enforcement script per subsystem. No script → not done.**
- **The lift rule.** Default-on requires **≥3pp accuracy lift AND ≤15% billed-token
  overhead**, cross-tier, per task class, where billed input tokens =
  `inputTokens − cacheReadInputTokens` (falling back to `inputTokens` when a provider
  reports no cache figures; output tokens billed in full). Otherwise opt-in, or removed.
  `ablation-warden` holds veto. The rule is an AND, and the token leg is measured in
  **tokens**, not USD (`gate/types.ts` `LiftPolicy.tokenLeg`, `gate.ts` — the gate has no
  USD field at all). Amended 2026-08-24 from a raw-token leg — see
  [[../../Decisions/2026-08-24-external-research-convergence-amendment]] §4 (F-3: raw
  tokens stopped being a sound cost proxy once prompt caching shipped).
- **Honest-claims law** (08 §binding) applies to receipts, forks, replay, and our own headlines.
- The meta-loop DAG is one-directional; control re-enters as ledger entries only.
- Falsified levers stay dead. Non-goals in 08 §9 carried.
- **A surprising measurement indicts the instrument first.** Four findings have been
  retracted to one tool-surface confound; a fifth (§5.1) died on re-measurement.
- **Modality-neutral core (NEW, ratified by the owner 2026-11-05).** The OS builds
  coding, voice and multimodal agents, not only general text agents. No new kernel,
  substrate, ledger or contract type may assume a turn, a tool result or an artifact is
  a string. Owed, in program order (detail in Plan 9 principle 8,
  [[../../Planning/Implementation-Plans/2026-11-04-architecture-convergence-program]]):
  run control supports streaming turns, interruption (a voice barge-in is a controller
  event like stop) and a latency budget beside the token budget (Plan 9 Phase 2);
  message and tool-result content become typed parts (text, image, audio, file/artifact
  reference) with text as one part kind (Phase 4); ledger artifacts are typed references
  (file, diff, image, audio clip, test run) so coding agents get workspace diffs and test
  results as first-class evidence. Today's `content: string` kernel messages are the
  known debt, not a precedent.

## 3. Convergence rulings (binding — where documents would collide)

- **C1 — One event store.** RunLedger is the substrate. Trace JSONL, EventBus, `run_events`,
  and `steps[]` are projections. No second store. *Satisfied for reasoning facts
  (Wave C.2); engine lifecycle events and raw LLM exchange are still separate — see §6.5.*
  Raw LLM I/O stays a linked replay record, deliberately **not** ledger data.
- **C2 — One contract.** RunContract is the single typed answer to "what does done mean" —
  read by the terminal gate, the receipt, Arc 2's policy boundary, and the bench.
- **C3 — One trust spine.** evidence (ledger) → decision (gate) → record (receipt).
- **C4 — One instrument.** `packages/eval` and the bench lift-gate are one artifact.
  Exactly one definition of "improvement" in this codebase.
- **C5 — Teams wait for perception.** Arc 3 requires RunAssessment + contract. A parent
  cannot supervise progress that isn't measured. (A2A last-mile wiring is independent.)
  *Forward input, not scope (added 2026-08-19, external research pass): today's `compose`
  package is killswitches only (`budget-limit`, `timeout-after`, `max-iterations`,
  `watchdog`, `require-approval-for`) — no topology/orchestration surface exists yet, so
  there is nothing to "expand" pre-C5. 2026 harness-engineering literature converges on
  patterns worth evaluating once Arc 3 opens: task-adaptive topology selection
  (parallel/sequential/hierarchical/hybrid per task shape, not one fixed pattern),
  subagent isolation with a rebuilt permission context per spawn (not inherited wholesale),
  and a "puppeteer" orchestrator role split (planner/executor/validator) over the A2A
  protocol for inter-agent discovery. None of this is authorized before RunAssessment
  ships — §8's WIP=1 rule still applies.
  **Ruling 2026-11-12 (owner):** Cortex workflows (author-drawn durable graphs of
  single-agent runs, no kernel or delegation change) and the plugin trust layer with the
  already-converged extension points are NOT held by C5; supervisor/debate/topology
  selection still are. See [[../../Decisions/2026-11-12-workflows-plugins-and-c5]].
- **C6 — The flywheel is the policy compiler grown up.** Arc 4 + Wave G + Phase 7 are one movement.
- **C7 — One terminal truth.** **NEW 2026-08-12.** `run()`, `runStream()`, durable rows,
  trace completion and UI state are projections of one supervisor-owned outcome. No path
  reconstructs completion independently. (Supersedes the old C7 launch-line clause, long discharged.)

## 4. Verified state (refreshed 2026-12-16)

Every row below was checked against `origin/dev` on 2026-12-16 (`db01740e7`). The
2026-08-12 table follows as dated history (§4.1); its rows are superseded where a row
below says so, and read as of their stated dates otherwise.

| Fact | Value | Source |
|---|---|---|
| Released | **v0.21.0**, live on npm since 2026-12-11; tag `v0.21.0` = `e74bdbf67` | `npm view reactive-agents version` = `0.21.0`; `git rev-parse v0.21.0` |
| Unreleased on `dev` | **50 commits / 30 merged PRs** since `v0.21.0` (Trains 1-3, §4.2); 14 changesets pending in `.changeset/`; next release proposed as **0.22.0** (PR #367 title); tag and publish are owner-gated | `git log v0.21.0..origin/dev`; `ls .changeset`; PR #367 |
| Public builder withers | **91** (was 85 on 2026-09-15) | `packages/runtime/tests/wither-census.test.ts`: its tests fail on any live wither without a row or any row without a live wither (`:150-160`), so rows = live count |
| Wither proof census | **62 PROVEN / 23 UNOBSERVABLE-DETERMINISTIC / 6 INFRA** of 91 (was 48 / 32 / 5 of 85). Last census edit: #334 (2026-12-12), the 4 remaining batch-2 withers (#213) | `wither-census.test.ts` rows counted by `status:` |
| Ledger | **93 entries**, 87 dated 2026-08-13 or later. By decision since 2026-08-13: opt-in 18, inert 12, reject 11, underpowered 11, shifted 6, inconclusive 5, improved 3, regressed 3, no-change 3, fixed 7, baseline 8. A count of entries is not a count of lift passes; do not read it as one | `wiki/Research/Harness-Reports/improvement-ledger.json`, `jq` group by `decision` |
| Lift results since August | Tool schema allocator A/B: **OPT-IN, +8.9pp, −42.3% billed tokens** (2026-12-01, `3eb3f2f10`; an earlier run before root fixes read −7.2pp / −26.1%, `d796d6f86`). Adaptive mechanisms: **final-turn thinking and input prefetch gate DEFAULT-ON-ADAPTIVE**; act-or-answer adaptive and recall-from-start stay opt-in (2026-12-02, `d8c07dee8`). Act-or-answer retry: opt-in, +0.9pp, −7.0% billed (`7fd69b476`). Delegate charter as default-on: **REJECT** (2026-12-08, `54d2b6c6f`). **Resource meter (#329, PR #354): UNDERPOWERED, booked inconclusive, stays opt-in** — +1.0pp lift, +7.6% token overhead, no tier resolved a lift, and the run could detect about 25pp, not 3pp (ledger entry 93, corrected by PR #363) | `wiki/Research/Ablations/2026-12-02-adaptive-mechanisms.md`; `wiki/Research/Ablations/2026-12-15-resource-meter/README.md`; ledger |
| Slim install | Provider SDKs and OpenTelemetry are optional peers (#310, PR #338). A packaging change, not a lift-gated mechanism, and a breaking install change that PR #367 documents | PR #338; `.changeset/slim-default-install.md` |
| Per-model reliability matrix | Published (#316, PR #350; Haiku row PR #360). PR #367 states five measured models and names the unmeasured ones | PRs #350, #360, #367 |
| `_enableReasoning` default | `false` (`packages/runtime/src/builder.ts:455`) — gates reasoning EXTRAS only; the kernel is the sole agent loop for every builder (§6.1) | `builder.ts:455` |
| Ledger declared-orphan baseline | `ORPHAN_BASELINE=()` (empty) | `scripts/check-orphans.sh:43` |
| Strategy files | 11 `.ts` files, **5,635 LOC** in `packages/reasoning/src/strategies/`, helpers such as `memory-fence.ts` included. The 2026-08-12 figure was 8 strategy files at 7,628 LOC; the bases differ, so no reduction is claimed | `wc -l` of non-test files there |
| Harness overhead against a raw API loop | **Not measured; no comparator exists** (ruling below) | ruling below |

**Ruling 2026-12-16 (owner, item 31): "reasoning extras off" is the accepted
kernel-overhead floor for now.** The old `+141% tokens / +156% cost` figure compared
against an inline loop that no longer exists (stale note under §4.1). No raw
`messages.create` comparator is built. The accepted comparator is the kernel with
reasoning extras off against the same run with them on. Wording required wherever
overhead is cited: **"measured against reasoning extras off, not against a raw API
loop."** The framework's true kernel-versus-raw-API overhead stays unstated. The 15%
token ceiling in §2 is unchanged and is judged per mechanism against its own off arm,
as before. Revisit only if a claim needs the raw-API number.

### 4.1 History: the 2026-08-12 table

Superseded rows (Released, Lift measurements, Public builder withers, Wither proof
census, Strategy implementations, the +141% figure) are replaced by the table above.
The rest were not re-verified on 2026-12-16.

| Fact | Value | Source |
|---|---|---|
| Released | v0.14.0, 34 packages, live on npm — **superseded 2026-12-16** | — |
| Harness overhead, `full` vs `bare` | **+141% tokens / +156% cost — STALE, see note** | [[../../Research/Harness-Reports/2026-07-28-corrected-composite-rebaseline]] rung 2, haiku, n=3, T=1 |
| Against this document's own 15% ceiling | fails by **~9.4×** | ibid. |
| Lift measurements attempted / passed | **8 / 0** (as of 2026-08-12; superseded 2026-12-16, current record in the ledger row above) | ibid. + §5.2 |
| Default path meta-loop reachability | **7 event kinds**; `.withReasoning()` = 12; control plane needs `.withLongHorizon()` | `meta-loop-reachability.test.ts` |
| `_enableReasoning` default | `false` (`builder.ts:361`) — gates reasoning EXTRAS only; the kernel arm is the sole agent loop for every builder since Move 1 merged (`be71c87b`, 2026-08-13) | superseded 2026-08-13, re-verified 2026-09-03 (`runtime.ts:761-767`) |
| Public builder withers | **85** (was 83 at 2026-08-12; grew before this wave, unrelated to it) — **superseded 2026-12-16: 91** | verified 2026-09-15, `wither-census.test.ts` |
| Wither proof census | **48 PROVEN / 32 UNOBSERVABLE-DETERMINISTIC / 5 INFRA** of 85 total — **superseded 2026-12-16: 62 / 23 / 6 of 91** | `packages/runtime/tests/wither-census.test.ts`, Task 8, 2026-09-15 — batch 1 (behavioral seam tests) shipped; batches 2-4 queued as backlog |
| Strategy implementations | 8 files, **7,628 LOC** — superseded 2026-12-16 (different basis, see above) | verified 2026-08-12 |
| `LLMRequestCompleted` producers | 1 (was 0) | `scripts/check-cost-accounting.sh` |
| Ledger declared-orphan baseline | **`()` empty** (was `("handoff")`) | `scripts/check-orphans.sh`, wire-or-delete wave Task 5, 2026-09-15 — strategy-switch handoff now writes a real ledger fact; also fixed a real dropped-ledger bug found along the way (prior strategy's ledger was silently discarded on switch) |
| Experimental harness flags | **3 deleted** (`RA_OVERHAUL`, `RA_THOUGHT_CONTINUITY`, `RA_TOOL_OBSERVE_SYMMETRY` — all measured inert/no-lift), **2 kept opt-in** (`RA_TOOL_INDEX`, `RA_RATIONALE_AUDIT` — insufficient measurement power / non-accuracy purpose) | `wiki/Decisions/2026-09-15-experimental-flag-verdicts.md`, wire-or-delete wave Task 6/6b |

The +141% figure replaces an earlier 555–640%, which was computed with a broken
instrument (Anthropic `usage.input_tokens` counts only the uncached remainder; fixed
`2f97ca1e`). **Do not cite 555–640% anywhere.** Scope limits on +141%: one task, one
model, n=3, and `bare` is RA's inline loop rather than a raw API loop — so it is a FLOOR.

**⚠ STALE as of 2026-09-03 — the `bare` arm itself no longer exists, not just the
instrument.** `+141%/+156%` was `prune+discover` vs the pre-Move-1 inline loop
(`.withReasoning()` absent selected a genuinely separate, kernel-free think/act/observe
implementation). Move 1 (`be71c87b`, 2026-08-13) made the kernel the sole agent loop for
every builder, and the inline loop was deleted outright (`e36cd897`, 2026-08-23). Running
`disclosure-ablation.ts`'s `"inline"` arm today no longer measures "kernel vs no kernel" —
it measures "kernel with reasoning extras off vs on," a smaller and different comparison
(see the script's own corrected header, updated 2026-09-03). **There is currently no
bare-API/no-kernel comparator in this codebase**, so neither the 2026-07-28 number nor a
fresh run of the same script can state the framework's true kernel overhead. A new
baseline needs either a literal raw-`messages.create` comparator or an explicit ruling
that "reasoning extras off" is the accepted floor going forward. **Resolved 2026-12-16:
the owner accepted "reasoning extras off" as the floor (ruling under the §4 table).** Do
not cite +141%/+156% as current framework overhead.

### 4.2 Trains 1-3: landed on `dev` since v0.21.0 (recorded 2026-12-16)

All PRs below merged to `dev` after the `v0.21.0` tag and are unreleased. The Train 1/2/3
split of these PRs is not recorded anywhere in the wiki, so it is not reproduced here
(UNVERIFIED); they are mapped by strand (§1) from each PR's own title, with the issue each
closed. Source for every row: `gh pr list --state merged` and `git log v0.21.0..origin/dev`.

| Strand | PR (issue) | Landed |
|---|---|---|
| **P — Product, Arc 2 slice 1** (boundary + gate) | #332 (#327): batch approval atomicity (`kernel/capabilities/act/batch-approval.ts`), fail-closed approval and policy hooks, compaction deferral while approval is pending | 2026-12-12 |
| **K — Kernel** | #333 (#321): `iterateUntil` prototype and inline reflexion loop reverted. #337 (#314): child-failure stream invariants, `rax run` AgentConfig parity. #354 (#329): opt-in per-iteration resource meter, `prompt.meter` hook, `thinHarness()` preset, with its lift ablation (UNDERPOWERED, §4) | 2026-12-13 to 2026-12-16 |
| **T — Truth** | #334 (#213): 4 remaining batch-2 withers proven red-on-cut. #341: 4 RunLedger eval dimensions and BYO `rax eval gate` (C4). #350, #360 (#316): per-model reliability matrix. #361, #363 (#359): strict improvement-ledger load; 7 underpowered ledger entries corrected to inconclusive | 2026-12-13 to 2026-12-16 |
| **P — Product, reach and install** | #338 (#310): slim default install. #340 (#312): OpenTelemetry GenAI semantic conventions beside OpenInference. #347 (#328): MCP v2 migration (MCP half only; A2A v1 deferred to Arc 3 per PR #367). #344: composable `withProviderFallback`. #343: gateway and channels `NO_REPLY` silent completion. #331: AI SDK 6 `LanguageModelV3` support | 2026-12-12 to 2026-12-13 |
| Fixes and tooling | #330, #336, #339, #348, #366 (tool and agent fixes); #326, #345, #349, #352, #353 (tooling, including the warden-coverage CI gate #353); #346, #362 (test fixes); #351 (doc sync) | 2026-12-12 to 2026-12-16 |

PR #367 (release truthfulness for 0.22.0) was open at this writing.

## 5. Measurement rulings that close open questions

### 5.1 "Lazy pruning harms small local models" — **DEAD. NEW 2026-08-12.**

The 2026-07-28 re-baseline filed a lead: pruning ON = 2/12 deliverables vs full-surface
11/12, Fisher p ≈ 3.2 × 10⁻⁴, same sign on two local models. It was never acted on
because half the cells were `llm_error`-confounded.

**Re-measured 2026-08-12** (`disclosure-ablation.ts`, same two models, n=2 each):

| mechanism axis | July 2026 | August 2026 |
|---|---:|---:|
| pruning ON (`prune+discover` + `prune-only`) | 2/12 | **7/8** |
| full surface (`no-prune` + `stable-surface`) | 11/12 | **8/8** |

Zero `llm_error` cells. `status` now agrees with `correct` in every cell, where in July
correct deliverables were being reported as failures. **The finding was an artifact of the
filesystem-blind success authority and the `discover-tools` dead end, both fixed in August**
(`92dc591e`, `e1def881`, plus Move 2 disk grounding). The lead is closed, not deferred.
Pruning is now a **token optimization (saves 4–18%, model-dependent), not a correctness
factor.** It belongs in a profile, not in a hidden default.

### 5.2 `discover-tools` is pure cost — **REMOVE. NEW 2026-08-12.**

| evidence | value |
|---|---|
| `discover-tools` invocations across 4 datasets, 3 models, 2 dates, ~35 cells | **0** |
| Token cost, holding pruning constant (`prune+discover` vs `prune-only`) | **+4.9%** |
| Deliverable correctness, same comparison | 3/4 **vs** 4/4 |
| Independent measurement (Move 0 disclosure-ablation) | "buys nothing" |
| Wire cost (Move 1 P2, gemma4:12b native-FC) | ~1,000 chars of schema **per call** |
| Failure mode it creates | F8: 6,691–8,397 tokens burned, `evidenceDelta=0`, fabricated answer |

It exists only to rescue tools that pruning hid, and it never fires. Removing it passes
the §2 lift rule on both legs (token leg −4.9%, accuracy leg no regression) — **the first
mechanism decision in nine attempts backed by a clean measurement, and it is a removal.**
Scope limit: n=2 per model, one task shape, 10-builtin surface, local tier only; the
zero-invocation record is the load-bearing fact, not the n=2 correctness delta.

**Amended 2026-09-03 — REMOVE overridden, kept opt-in-by-profile instead.** This
verdict was measured when `discover-tools` was gated purely on `RA_TOOL_DISCOVERY`/
`RA_LAZY_TOOLS` (default ON regardless of tier), so "never fires" meant it was
paying a cost on every tier including ones where it structurally can't help. F-4
(disclosure-mode wiring, closed same day — see `run-envelope-config.ts`) made
`ContextProfile.toolDisclosureMode` finally reach `tool-capabilities.ts:155`'s
`h.toolDiscovery` gate, so registration now genuinely follows the tier's disclosure
posture: local ("index" mode) excludes it, mid/large/frontier ("hybrid"/"discover")
include it. Owner judgment: deleting a mechanism that only just became correctly
scoped throws away a real capability on the strength of a measurement taken under
the broken wiring. Re-measure the zero-invocation claim under correct gating before
re-opening REMOVE.

### 5.3 `RA_STABLE_TOOL_SURFACE` — stays opt-in

Fails the token leg on every tier (+33.3% vs default at haiku, +92.0% granite4, +221.4%
vs inline) against a 15% ceiling. Accuracy leg not established cross-tier: rung 2 cannot
measure it (every arm at ceiling 3/3). The rule is an AND. **§2 was not reinterpreted to
fit the result** — it costs 4.4% *less money* and is the only arm that caches by
construction, and it still fails, because the rule says tokens. A proposed amendment is
filed ([[../../Decisions/2026-07-29-lift-rule-cost-vs-tokens-amendment]]); **it is not in
force, and ratifying it would promote nothing.**

**Superseded 2026-08-24, re-measurement CLOSED 2026-09-03.** The verdict was correct
under the rule as written; the rule's token leg was cache-blind. Re-measured under the
corrected billed leg (W1, amendment §W1): **+66.5% billed overhead vs the 15% ceiling —
REMOVE**, same disposition as the original verdict, now under the honest instrument.
Flag deleted at the root (`a05a0e8a`/`61d90cb7`). Nothing further to re-measure here.

### 5.4 The measurement ladder (ratified 2026-07-28)

**Rung 1** deterministic replay over the golden corpus — does the machinery fire, at zero
tokens. **Rung 2** haiku composite — fast, cheap, directional. **Rung 3** fast local
tool-callers, non-reasoning. Cross-tier promotion needs rungs 2 and 3 to **agree in sign**.

Rung 1's blind spot is now known and must be stated with every INERT verdict: the corpus's
`builtins` sets are too small for pruning to hide anything, so `RA_LAZY_TOOLS` and
`RA_TOOL_DISCOVERY` bucket INERT for a corpus reason, not a mechanism reason. **Grow the
corpus before reading INERT as "dead."**

## 6. The architecture smells (the actual debt — **NEW 2026-08-12**)

One disease: **boundary multiplicity.** The same concept is represented and reinterpreted
in more than one place, so a fix at one site silently fails at another. Every item below
was verified against source on 2026-08-11/12 (13 of 14 citations confirmed; full
fact-check in [[../../Decisions/2026-08-11-vet-and-amend-agentic-powerhouse-proposals]]).

**6.1 Two agent loops — RESOLVED 2026-08-13 (`be71c87b`), inline arm deleted `e36cd897`
(2026-08-23), re-verified 2026-09-03.** The kernel arm is now the sole agent loop for
every builder, bare or `.withReasoning()`; `_enableReasoning` only gates extras.
`execution-engine.ts`'s old inline think/act/observe branch is gone — grep for
`inlineLoop`/`runInlineLoop`/`minimalLoop` returns nothing. *Owned by Move 1 — closed.*

**6.2 Terminal truth reconstructed, not projected.** The kernel produces terminal state;
`reactive-agent.ts:1458-1522` then re-derives tool calls, deliverables and goal-achieved
from `reasoningSteps`, and `execute-stream.ts:535-814` does it a third time. *C7.*
**STILL OPEN, narrowed (re-verified 2026-12-16).** The duplicate derivation is gone:
`run()` (`packages/runtime/src/agent/run-task-effect.ts:332`) and `runStream()`
(`packages/runtime/src/engine/execute-stream.ts:568`) both call one `deriveTaskOutcome`
(`engine/finalize/derive-outcome.ts:99`), and the kernel's reconciled `TerminalOutcome`
is read in one place (`engine/finalize/terminal-outcome-read.ts`). What remains:
`deriveTaskOutcome` still reconstructs tool calls, deliverables and goal-achieved from
`reasoningSteps` (`builder/helpers.ts:206`, `:293`) instead of projecting the kernel's
terminal state, so C7's "projection of one supervisor-owned outcome" is not yet met.

**6.3 Stream execution detached from its caller.** `execute-stream.ts:811-814` uses
`Effect.forkDaemon` for correctness-critical work; `run-controller.ts:247-251` aborts only
its own controller. Cancelling a stream does not stop the run — measured: a second run
overlapped the first while its model request was still completing.
**STILL OPEN, narrowed (re-verified 2026-12-16): the symptom is fixed, the daemon
remains.** The producer is still forked detached (`engine/execute-stream.ts:825`,
`Effect.forkDaemon`), but its fiber handle is captured and `Fiber.interrupt`ed on abort
(`execute-stream.ts:~851-866`), and the kernel loop checks the terminate signal before its
next provider call. `packages/runtime/tests/stream-terminate-no-further-calls.test.ts`
pins "terminate a stream, no further provider call". `execution-engine.ts:588` also uses
`forkDaemon`, for debrief finalization only (`finalizeDebriefBackground`), not
correctness-critical. Other runtime `forkDaemon` sites (`engine/finalize/run-cost.ts:156`
and `:165`, `engine/phases/memory-flush-dispatch.ts:47`, `engine/human-gate.ts:473`) were
not audited for criticality: UNVERIFIED.

**Audit result (PR #385, merged 2026-12-17; table in its description, one stale comment fixed
in `tool-observe.ts`).** Every non-test detached fiber under `packages/*/src` was classified.
`run-cost.ts:165` and `execution-engine.ts:588` are joined by `dispose()`; `human-gate.ts:473`
has no correctness loss found; `run-cost.ts:156` settles on every exit but is not
dispose-tracked (race with `dispose()` UNVERIFIED, no test). Defects found: the moderate
memory flush (`memory-flush-dispatch.ts:47`) and the per-iteration learning write
(`iterate-learn-seam.ts:52`) were untracked daemons (#382, **fixed 2026-12-17 by PR #386**,
see below); A2A `tasks/cancel` does not interrupt its executor (#383, **open**). The
streaming debrief path never registers its fiber in `_pendingDebriefs`: UNVERIFIED.

**Background-work registry (#386, merged 2026-12-17, closes #382).** Both detached sites
above now go through `forkBackground` on a per-agent `BackgroundWork` registry
(`packages/core/src/services/background-work.ts`); `dispose()` joins the work (30 s limit,
then interrupts and emits `ErrorSwallowed`) while memory and the EventBus are still open.
Bare kernels without a registry keep the old daemon. Other sites in the PR #385 table remain
as classified there.

**6.4 Tool execution has two boundaries.** `executeToolAndObserve()`
(`tool-observe.ts:246-484`) owns policy, approval, observation, ledger and events; the
kernel parallel batch bypasses it and calls `executeNativeToolCall()` directly
(`act.ts:621-703`) — the code comment says so.
**RESOLVED 2026-08-18; re-verified 2026-12-16.** The parallel batch calls
`executeToolAndObserveBatch` (`kernel/capabilities/act/act.ts:656`), the batch entry point
of the same primitive the single-call path uses (`act.ts:807`, `executeToolAndObserve`).
The one non-test caller of `executeNativeToolCall(` is inside the primitive
(`tool-observe.ts:764`); `act.ts` only mentions it in a comment (`:803`).
`kernel/capabilities/act/one-execution-boundary.test.ts` pins three behaviours (deny by
default, error-recovery guidance, argument healing) identically for batch members. Stale
comment to fix: `tool-observe.ts:642` still says the parallel batch "bypasses this
primitive"; it does not.

**6.5 Evidence semantics differ by caller. RESOLVED 2026-08-18** — callers derive coveredTools from ledger-backed deriveRequirementEvidence (terminal-gate.ts header, divergence (b)); verified 2026-09-14. `terminal-gate.ts:26-35` documents it: the
kernel counts a required tool covered when **attempted**, plan-execute when **completed**.
`final-answer` is exempt from grounding and coverage entirely (`:241-246`).

**6.6 Two path-confinement authorities. RESOLVED** — path-resolver.ts no longer remaps out-of-root paths; file-operations.ts throw is the sole authority; verified 2026-09-14. `healing/path-resolver.ts:43-55` silently remaps
an out-of-root absolute path to a working-dir basename; `skills/file-operations.ts:371-386`
independently **throws** on traversal, against a different root (`getFileRoot()`). Symptom
F9: `file-write` and `file-read` both succeed, terminal verification checks the original
path, run fails after successful execution. *Fix = pick one authority, delete the other —
narrower than the "canonical argument identity everywhere" the 08-10 proposals asked for.*

**6.7 Work paid for and discarded.** `iterate-pass.ts:630-671` computes recall context and
skills, then `void`s both — the comment admits it. The `goal_state` half is RESOLVED
(2026-09-05, `d5000dd4`): plan-execute's composite steps now thread `Plan.steps`
(the codebase's one typed sub-goal ledger) into `KernelInput.remainingGoals`, so
`volatile-tail.ts` has a live producer. Cross-tier lift measurement is still
open (Step 5's own bar — recall got it, this hasn't) before promoting beyond
plan-execute; see DEBT-REGISTER D-2026-07-28-C.

**6.8 Two memory consolidators. RESOLVED (verified 2026-08-24).**
`packages/memory/src/extraction/` contains only `memory-extractor.ts`;
`packages/memory/src/services/memory-consolidator.ts` is the sole consolidator
implementation. See
[[../../Decisions/2026-08-24-external-research-convergence-amendment]] §2 F-5.

**6.9 The measurement substrate is unvalidated.** `trace/src/replay.ts:15-28` casts
arbitrary parsed JSONL to `TraceEvent` with no schema check. This is the instrument.
**Still open (checked 2026-08-24).** `replay.ts` now rejects malformed lines via
`isTraceEvent`, but per its own JSDoc this "only checks that `kind`/`runId` are present —
it is not a full per-kind schema check." The instrument still admits any payload shape.
**RESOLVED 2026-12-10; re-verified 2026-12-16.** `parseTrace` (`packages/trace/src/replay.ts:42`)
now validates each line against a schema for its event kind through `checkTraceEvent`
(`packages/trace/src/event-schemas.ts:662`; commit `6901db518`, 2026-12-10), counting
skipped lines by reason on `Trace.skipped`. Pinned by
`packages/trace/tests/event-schemas.test.ts`.

**6.10 Configuration has seven representations.** Builder private fields → `BuilderState`
→ `BuilderRuntimeStateView` → `RuntimeOptions` → `ReactiveAgentsConfig` → `AgentConfig`
schema → hand-written serializer. 91 withers on the public surface (§4). Full and light runtimes
use separate layer graphs. *Real debt, but DX debt — see §7's ordering.*
**STILL OPEN (re-verified 2026-12-16).** Six of the named representations still have their
own definition: `BuilderState` (`builder/withers/_state.ts:68`), `BuilderRuntimeStateView`
(`builder/build-effect/runtime-construction.ts:126`), `RuntimeOptions`
(`runtime-types.ts:139`), `ReactiveAgentsConfig` (`types.ts:787`), `AgentConfig`
(`agent-config.ts`), and the hand-written serializer (`serializeBuilder`,
`builder/to-config.ts:175`; `agentConfigToJSON`, `agent-config.ts:906`). The builder's
private fields (`builder.ts:455`) remain. Whether the count is still exactly seven, and
whether the full and light layer graphs are still separate: UNVERIFIED.

**6.11 Leaks and stubs.** `build-validation.ts:338-347` prints the first 8 characters of the
API key to console on every build. `cost-track.ts:20-48` hardcodes `tier:"sonnet"` and
`inputTokens: 0` (scoped: only runs under `.withCostTracking()`, default off).
`calibration.ts:161-184` returns a deliberately empty adapter.
**API-key-prefix leak: RESOLVED (verified 2026-08-24).**
`packages/runtime/src/build-validation.ts:353-363` now emits `(set)` / `(missing)` /
`(not required)` / `(set via .withProvider config)` — no key material reaches the log. See
[[../../Decisions/2026-08-24-external-research-convergence-amendment]] §2 F-5. `cost-track.ts` is RESOLVED (classifies tier via `classifyTier(model)`, reads `metadata.inputTokens`; verified 2026-09-14). `calibration.ts` returns an empty adapter overlay **by design** (see its JSDoc — every intent is delivered through a live non-adapter channel); not a stub.

## 7. The ordered path

**The axis is how much the harness spends per model turn and how much it hides from the
model.** That is what must become explicit, measurable and per-tier — a frontier model with
prefix caching and a 4GB local tool-caller want opposite settings, and today both get one
hidden default. Profiles are that axis made explicit; ownership convergence is what makes
profiles enforceable. Order follows cheapness and measurability, not architectural elegance.

**W1/W2 — cost instrument truth + cache explainability (2026-08-24 amendment).** Inserted
ahead of Step 0 residue: every remaining step is scored by this instrument, and 09 §2's own
doctrine ("a surprising measurement indicts the instrument first") applies to §2 itself.
W1 fixes F-1 (produce `LLMRequestCompleted`), F-2 (thread cache fields to metadata and
receipt), F-3 (billed-token lift-gate leg), and re-runs the disclosure ablation under the
corrected leg. W2 adds a stable-prefix hash + tool-surface hash to every exchange and
receipt so a `cacheRead=0` is attributable to a named segment — ships in the same slice as
W1. Full workstream table (W1–W7):
[[../../Decisions/2026-08-24-external-research-convergence-amendment]] §4. Landed:
`scripts/check-cost-accounting.sh`; §4 verified-state row above.

**Step 0 — forced fixes.** No lift gate needed; each is deterministic or a pure removal.
Remove the API-key prefix (6.11). Validate trace JSON at load (6.9). Delete `discover-tools`
(§5.2). Add no-progress termination for repeated no-evidence discovery/meta-tool loops (F8).
~~Fix `cost-track` tier/input tokens (6.11)~~ done (verified 2026-09-14).

**Step 1 — one loop.** Finish Move 1: land P2 (gate meta-tool schemas on actual need — the
measured +73–100%/call wire tax), then merge Step 1 and delete the inline arm (6.1).
`check-single-loop.sh` red-on-cut. **P2 remains the abort gate.**

**Step 2 — one terminal outcome.** C7. Make `run()`/`runStream()`/receipt/durable projections
of one outcome (6.2), and remove correctness-critical `forkDaemon` (6.3). Red-on-cut:
terminate a stream, assert no subsequent provider call.

**Step 3 — one execution boundary.** Batch-capable scheduler with `executeToolAndObserve()`
as its single-call adapter (6.4); one ledger-backed `RequirementEvidence` replacing
attempted-vs-completed (6.5); one path authority (6.6).

**Step 4 — profiles.** Promote tool-surface policy, iteration budget, strategy cost ceiling
and context allocation into named per-tier profiles. Pruning becomes a profile knob (§5.1),
not a hidden default. This is where "dynamic harness per model tier" actually lands, and it
is only honest after Steps 1–3 give it one place to apply.

**Step 5 — context and cost economy.** One allocator; stable prefix vs dynamic tail;
surface/prompt hashes so every cache hit is explainable; compaction before the window is
consumed; inject recall or don't compute it (6.7).

**6.7 recall half: MEASURED, DON'T COMPUTE IT. NEW 2026-08-20.** Issue #129 Phase 1
(`RecallService` seam) shipped 2026-05-23, Phase 2 (writers) never dispatched. Spike this
date: retrieval itself works (rung-1 zero-token differential probe, 4 task shapes, 62.5%
divergence rate — bootstrap-only query genuinely misses facts a per-iter query would find).
But **injecting that content never changed model output**, tested 3 ways, n=5 replicates ×
2 local tiers (gemma4:12b, granite4:latest), real kernel wire (not simulated): raw fact
dump, bare fact as a user turn, filesystem-pointer + imperative instruction. **0.0pp lift,
all three, both tiers.** The filesystem-pointer variant was worse — models never called
`file-read` on the referenced note despite the explicit instruction. Same disposition class
as §5.2 (`discover-tools`): clean measurement, negative, → **park `RecallService` Phase 2,
do not build the writers.** Leave the Phase 1 seam as dead scaffold (same acceptance as the
unwired `loadProfile` method already gets). Untested: frontier-tier models (haiku/sonnet+)
on the same harness — if a future need justifies it, that is the one gap left, not more
local-tier phrasing attempts.

**The actual filesystem-memory answer is the boundary that already works.**
`MemoryService.bootstrap()`/`flush()` + `MemoryFileSystem` already do Manus-style
compression (full detail off to `memory.md`, short reference loaded once) at the **run**
boundary, not per-iteration — this is proven-live plumbing, just default-off since v0.12.
The open question worth measuring is whether defaulting it on clears the lift rule — a
separate, untested question from per-iter recall, and the more promising one given per-iter
injection's flat result.

*Alternate hypothesis, not yet tested (added 2026-08-19, external research pass).* This
step assumes the lever is **pruning** — hide surface, shrink the tail. MIT's RLM
(recursive language models, Aug 2026) is the opposite bet: don't hide context, let the
model **recurse over it programmatically** — decompose long input, spawn sub-calls over
slices, recombine — reporting inputs handled "two orders of magnitude beyond context
window" and +28.3% avg over a vanilla baseline on long-context tasks (RLM-Qwen3-8B).
These are not mutually exclusive — recursion is expressible as a strategy variant
(`src/strategies/`) that trades tokens for coverage on tasks where pruning would hide the
answer — but Step 5's allocator design should not assume pruning is the only lever before
this is measured. Do not build it speculatively; log it as an open alternate hypothesis for
whoever designs the allocator, gated by the same §2 lift rule as any other mechanism.

**Step 6 — config and memory convergence.** One spec compiled once; one consolidator (6.8);
retire builder-state mirrors (6.10). **Last, deliberately** — 85 withers is real debt with
no measurable performance leg, and doing it early would re-plumb every boundary above.

Then, and only then: Arc 2 (boundary + gate), Arc 3 (teams, gated by C5), Arc 4 + Phase 7 (C6).

**Status of the path, re-verified 2026-12-16.** Steps 0-6 above are the 2026-08 plan; the
§6 status lines are the record of what closed. Closed: 6.1, 6.4, 6.5,
6.6, 6.8, 6.9. Open, narrowed: 6.2 (shared `deriveTaskOutcome`, still rebuilt from
`reasoningSteps`), 6.3 (stream cancel fixed, producer still a daemon), 6.7 recall half
(parked, §7 Step 5 note), 6.10 (config representations). So Steps 2 and 6 carry residue.
Arc 2 is no longer "only then": **slice 1 landed 2026-12-12 (#332, closes #327)** with
batch approval atomicity, fail-closed approval and policy hooks, and compaction deferral
while approval is pending; the bring-your-own `rax eval gate` leg of its milestone gate
landed in #341. 08 §5's milestone gate also names a green policy enforcement test matrix
(deny, approve, budget-exceed at `execute()`) and a recorded honesty-default-on ablation
decision. Re-verified 2026-12-18 (owner-approved, item 65): the policy enforcement matrix
is **PARTIAL** (`deny` and `approve` green at `ToolService.execute()` in
`tool-approval-gate.test.ts`, `arc2-boundary-hardening.test.ts`, and
`batch-approval-atomicity.test.ts`; `budget-exceed` green at `ExecutionEngine.execute()`
in `budget-enforcement.test.ts` and `seam-run-stream-outcome-parity.test.ts`; per-tool
budget, `withPolicy`, and `IdentityService` enforcement inside `ToolService.execute()`
are unimplemented Arc 2 slice 2+ work), and the `honesty-default-on` ablation is **SPLIT**
(`RA_POST_CONDITIONS` has a recorded pre-H3 ablation in
`postconditions-ablation-2026-05-31.md` and shipped unconditional in `82f53cca4`;
`GuardrailService.checkOutput` is wired opt-in in `execute-output-screens.ts` /
`guardrail-output-screen.test.ts` with no default-on ablation decision or custom-detector
registration API). Arc 3 stays behind C5; its A2A v1
alignment half of #328 is deferred there (PR #367).

### 7.1 Re-ranked next work (owner-approved 2026-12-16, item 31)

Order, highest first. This replaces any earlier "what is next" reading of this section.

1. **DONE 2026-12-17 — Ship the combined release (Trains 1-3).** v0.22.0 tagged and
   published 2026-12-17 (tag `v0.22.0`; GitHub release published 08:59 UTC).
2. **DONE 2026-12-17 — Frontier cost and correctness** (#355 and #357 closed by PR #370,
   #356 closed by PR #381; issues closed 2026-12-16/17). Original item: #355 (Anthropic prompt cache never reads on Haiku:
   every call writes the whole input), #357 (Haiku runs end with `stop_reason=max_tokens`
   and no content at `maxTokens` 2000), #356 (trace cuts message text at 2000 chars,
   hiding the resource meter line). All three were open on 2026-12-16.
3. **Convergence debt (§6) plus the comparator ruling:** the open items above (6.2, 6.3,
   6.7, 6.10) and the comparator ruling recorded under §4.
4. **Train 4, Persistent Bot Mode (#335 RFC),** only after the Harness and Research Lead
   completes a landscape check. §7 sequences Arc 3 and teams behind Steps 1-3 and C5, so
   this item must not start ahead of them on the strength of the RFC alone.
5. **Warden and tooling work** (the memory pilot, PR #364, is on hold) runs only in free
   slots, unless it slows the factory.

## 8. What is NOT the path

- **A new north-star document.** Three attempts; all absorbed here.
- **A parallel multi-wave migration program** started before Move 1 merges. WIP = 1.
- **`RunSupervisor` / `AgentSpec` as a greenfield seam.** The diagnosis behind them is
  correct and is recorded as §6; the cure is Steps 1–3 done incrementally, each with its own
  abort gate. Their published estimates ("20–40% lower latency", "15–35% fewer tokens") are
  the authors' own directional hypotheses and **must not be promoted to expectations.**
- **Strategy merging as near-term work.** 7,628 LOC across 8 strategies is real duplication,
  but it is lifecycle duplication that Steps 2–3 remove structurally. Merging first would
  hand-edit code that convergence deletes.
- **Promoting a mechanism because it is elegant.** Eight lift attempts, zero passes. The one
  clean result to date (§5.2) is a deletion.

## 9. Authority hierarchy

1. **This document** — sequencing, convergence rulings, release slicing.
2. **08 v6.0** — product-arc content, exit gates, honest-claims law, non-goals.
3. **[[../Design-Specs/2026-07-11-harness-north-star-architecture]]** — kernel architecture (RATIFIED).
4. **[[../DEBT-REGISTER]]** — canonical debt ledger; §1 ratchet counts only go down.
5. **Active plans**, then **bench reports / improvement ledger** — the evidence record.

Conflict rule: lower documents defer upward. Changing a higher document is a ratification
event (decision doc), not an edit in passing.
