---
type: design-spec
status: proposed
created: 2026-12-19
tags: [architecture, unified-program, north-star, audit, strategy-to-policy, persistent-bot, stimulus-pipeline, lift-rule]
---

# Unified Program Refresh & Strategic Re-Architecture Proposal (09 Amendment Proposal)

> **Status:** Owner-gated ratification proposal against [[../Specs/09-UNIFIED-PROGRAM|09 — The Unified Program]] and [[../Specs/08-AGENTIC-OS-NORTH-STAR|08 — Agentic OS North Star]]. Audited against `origin/dev` at commit `d6537dcbc` (2026-12-19, 53 commits past `v0.22.0`). Per §9 of `09-UNIFIED-PROGRAM.md`, **no north-star document is edited in place here** and **no second north-star document is created** — Section 7 contains the exact numbered amendments ready to apply to `09-UNIFIED-PROGRAM.md` upon owner approval.
>
> **Terminology:** Follows the ratified [[2026-12-01-reactive-agents-ontology|Reactive Agents Ontology]] (`harness`, `kernel`, `kernel capability`, `lifecycle phase`, `run > pass > iteration`, `exit gate`, `milestone gate`, `rax diagnose`).
>
> **Honest-Claims Compliance ([[../Specs/01-RESEARCH-DISCIPLINE|01-RESEARCH-DISCIPLINE]]):** Every factual claim below cites an exact `file:line`, git commit/PR, or reproducible CLI measurement. Anything not measured on `origin/dev` is marked `UNVERIFIED`. Structural LOC tallies measure line-counted code deduplication, never claimed runtime latency or token reductions.

---

## 1. Executive Verdict

Between `2026-12-16` (the last `09` refresh, `db01740e7`) and `2026-12-19` (`d6537dcbc`), the ground underneath `09-UNIFIED-PROGRAM.md` shifted decisively:

1. **`v0.22.0` shipped** (`70e192616`, 2026-12-17) and **53 additional commits** landed on `dev`.
2. **Steps 1, 2, and 3 of `09` §7 are now 100% closed in code.** Smells `6.2` (one reconciled `TerminalOutcome`, PR `#407`) and `6.3` (scoped stream producer `#401`, A2A `tasks/cancel` `#397`, `BackgroundWork` registry `#386`) joined `6.1`, `6.4`, `6.5`, `6.6`, `6.8`, `6.9`, and `6.11` in the `RESOLVED` column. Only `6.7` (per-iteration `RecallService` scaffold waste) and `6.10` (config representations, now **9**, not 7) remain open.
3. **Arc 2's syscall boundary (`ToolPolicyGate` `#417` + `.withPolicy()` `#419`) and Train 4's Persistent Bot primitives (`#420`–`#425` + Cortex 3-Pane Workbench) landed on `dev`**, giving Reactive Agents TS the substrate for a category no TypeScript or Python framework currently owns — **an open, local-first, proof-carrying Persistent Agentic OS**.
4. **Simultaneously, deep code audit uncovered a critical split-truth risk:** Train 4's new engine primitives (`BotHome`, `StimulusPipeline`, `WaitService`, `BotSendService`) have **zero live callers** in `packages/gateway` or `packages/runtime/src/agent/gateway-runner.ts`; `rax trigger simulate` (`apps/cli/src/commands/trigger.ts:292`) omits the `ruleConfig` parameter so it cannot yet simulate candidate trigger rules; P2's `SkillGuard` (`#414`, 100% unsafe catch / 0% false-block) sits unwired while `skillSynthesis` defaults to `true` (`packages/runtime/src/execution-engine.ts:436`) and learned SQLite skills win name collisions over filesystem skills (`packages/memory/src/services/skill-resolver.ts:179-184`); and `packages/reasoning/src/strategies/` holds **62 non-test files (13,641 LOC)** — 2.42× the 11-file `5,635 LOC` top-level count cited in `09` §4 — containing **4,400 LOC of bespoke plumbing** and **4 competing strategy routers**.

### Summary Action Matrix

| Disposition | Item | Why |
|---|---|---|
| **KEEP** | Three strands (**K / P / T**), rulings **C1–C7**, **§2 Lift Rule** (`≥3pp` accuracy AND `≤15%` billed-token overhead), **Modality-Neutral Core**, `StrategyRun` substrate (`strategy-run.ts`), `ToolPolicyGate` (`tool-policy-gate.ts`) | Load-bearing laws that prevented speculative bloat (18 opt-in, 12 inert, 11 rejected in `improvement-ledger.json`) and converged the kernel, ledger, and exit gate. |
| **PROMOTE** | **1. Reactive Stimulus & Persistent Bot OS + Cortex 3-Pane Workbench** as Strand P's signature identity (`BotHome`, `StimulusEnvelope`, `StimulusPipeline`, `WaitService`, `WorkItem`, `DecisionGate`, `rax trigger simulate`).<br>**2. Safety-Guard Rule** (`item 46`) & **Learning-Evidence Rule** (P1 `#403`) into `09` §2.<br>**3. Four Token & Cost Efficiency Invariants** (`BTpS`, Zero-Token Idle Discipline, Prefix/Cache-Hit Floor, Zero Unaccounted Out-of-Band LLM Calls) into `09` §2. | Gives RA TS a defensible four-pillar moat against Claude Managed Agents, OpenAI Agents SDK/Codex, LangGraph, Mastra, PydanticAI, OpenHands V1, OpenClaw, and Hermes, while closing the evaluation loophole where safety guards and multi-episode learners lacked tailored gates. |
| **RE-SEQUENCE** | **1. Train 4.2 (Bot/Gateway Last-Mile Wiring)** immediately next.<br>**2. Train 5 (Safety & Truth Hardening):** wire P2 `SkillGuard` (`#414`), close Arc 2 residue, run P3/P5/Q1 spikes, fix H3 fixed-seed reuse (`#406` Q6).<br>**3. Move Phase 7A (`Strategy->Policy` Plumbing Elimination) AHEAD of Arc 3 (Teams / A2A v1.0)** as Train 6; keep Phase 7B (learned flywheel compilation) in Arc 4 behind P1 (`#403`).<br>**4. Step 4/5 Tier Profiles & Context Economy** as Train 7, **ahead of** Arc 3 (`RunAssessment` C5). | `09` §8 held strategy convergence behind Steps 2–3; Steps 1–3 and `StrategyRun` (`994 LOC`) are now **done**, whereas Arc 3 is still blocked by C5 (`RunAssessment`) and would multiply 4-way strategy-router split-truth across $N$ workers. Unwired Train 4 and unwired P2 `SkillGuard` are immediate integrity debts that must close first. |
| **RETHINK** | **1. §6.10 Config Convergence:** Reject a big-bang rewrite of 89 withers; compile fluent withers as **thin sugar over one canonical `AgentConfig` + `BotHomeManifest` + Open Agent Spec `26.1.2` AST**, and derive `createLightRuntime` as a profile slice of `createRuntime`.<br>**2. Four Strategy Selectors → One `HarnessPlan` Compiler:** Reconcile `compileHarnessPlan`, `adaptive.ts`, RI `bandit`, and mid-run `strategySwitching`.<br>**3. Two Tool-Policy Layers → One Execution Gate:** Keep `RunPosture` for tool-schema visibility (`project.ts`), delegate execution allow/deny/budget/approval solely to `ToolPolicyGate`. | Preserves 100% TypeScript fluent builder ergonomics while retiring 6 of 9 config representations incrementally, and eliminates internal harness policy collisions. |
| **CUT / DEMOTE** | **1. Delete `RecallService` per-iteration `void` call** (`turn-operations.ts:308-328`, `iterate-recall-seam.ts`) if P5 Haiku retest confirms `0.0pp` lift.<br>**2. Delete or wire `HarnessPlan`'s 3 dead fields** (`budget`, `toolSurface`, `memoryPosture` in `harness-plan.ts:96-105`) and `adaptive-judgment-questions.ts` (71 LOC shadow-only, 0 sites inverted).<br>**3. Deprecate `.withEvents()` permanent no-op** (`wither-census.test.ts:127`) and freeze `WITHER_CEILING = 89` (`builder-wither-ratchet.test.ts:56`).<br>**4. Explicit Non-Goals:** Polling `HEARTBEAT.md` LLM wake loops (OpenClaw anti-pattern), 10-backend external workflow adapter matrices, and self-modifying harness TypeScript source code before P1+P2 gates pass. | Every deleted dead seam shrinks maintenance tax and eliminates false signals for contributors and wardens. |

---

## 2. Refreshed §4 Verified State (`origin/dev` @ `d6537dcbc`, 2026-12-19)

Every row below was verified directly against `origin/dev` (`d6537dcbc8fafa7daf646b8f5fbb86bba09abf11`) on `2026-12-19`. Two measurement errors in the `2026-12-16` §4 table are explicitly corrected per the Honest-Claims Law.

| Fact | Verified Value (2026-12-19) | Exact Command / Code Citation |
|---|---|---|
| **Released** | **`v0.22.0`**, tagged and published 2026-12-17; tag `v0.22.0` = `70e192616e6fc2a6b278f02ffffe7f2a9f0d64c2`; `origin/main` synced at `625bfc7f2` | `cat VERSION` → `0.22.0`; `git rev-parse v0.22.0`; `CHANGELOG.md:8` |
| **Unreleased on `dev`** | **53 commits** since `v0.22.0` (`52` since `origin/main`: 44 merged PR commits `#364`–`#425` + 8 Cortex UX commits `50e9a0397`..`306494b96`); **27 pending changesets** in `.changeset/` | `git rev-list --count v0.22.0..origin/dev` → `53`; `ls -1 .changeset/*.md \| wc -l` → `27` |
| **Public builder withers** | **89** (`WITHER_CEILING = 89`). Net +1 since `v0.22.0` (`88 → 89`): added `.withPolicy()` (`#419`, `2e779fa15`). *(Correction to 2026-12-16 table: live count on `db01740e7` was **88**, not 91 — naive `status:` grep had counted 3 union literals in `type Proof` at `wither-census.test.ts:30-32`.)* | `packages/runtime/tests/builder-wither-ratchet.test.ts:56`; `packages/runtime/tests/wither-census.test.ts:35-149` (89 entries) |
| **Wither proof census** | **62 `PROVEN` / 22 `UNOBSERVABLE-DETERMINISTIC` / 5 `INFRA`** of **89**.<br>• Inside `22 UNOBSERVABLE-DETERMINISTIC`: **3 genuine live/HTTP** (`withAdaptiveHarness`, `withLongHorizon`, `withCortex`) + **19 temporary SILENT** (**8 batch 3** + **11 batch 4**, `#213`).<br>• Inside `5 INFRA`: `withProvider`, `withTestScenario`, `withReplayLLM`, `withLayers`, `withEvents` (permanent no-op). | `packages/runtime/tests/wither-census.test.ts:35-149` parsed by entry key |
| **Improvement ledger** | **93 entries total**, **87** with `createdAt >= "2026-08-13"`. Decisions since `2026-08-13`: `opt-in: 18`, `inert: 12`, `reject: 11`, `underpowered: 11`, `baseline: 8`, `fixed: 7`, `shifted: 6`, `inconclusive: 5`, `improved: 3`, `no-change: 3`, `regressed: 3`. | `wiki/Research/Harness-Reports/improvement-ledger.json` (`jq '[.[] \| select(.createdAt >= "2026-08-13")] \| group_by(.decision)'`) |
| **Learning-evidence gate (P1)** | **Shipped (`#403`, `589e4c979`).** `packages/benchmarks/src/gate/learning.ts` + `packages/eval/src/gate/` split `learning` tasks into `(cold, warmSameTask, transfer)` with required matched `learningOff` arm. Zero-token rescore of `adaptive-calibration` and `memory-flush` returned **`LEARNING EVIDENCE · INCOMPLETE`** (baseline pin withheld until matched/transfer arms run). | `packages/benchmarks/src/gate/learning.ts`; `wiki/Research/Harness-Reports/2026-12-17-learning-evidence-rescore/README.md` |
| **Skill write/retrieve guard (P2)** | **Ruleset & 52-skill corpus landed (`#414`, `32466be27`); UNWIRED in live runtime.** 19 deterministic rules across 4 threat classes in `packages/memory/src/skill-guard/`: **28/28 unsafe caught (100%)**, **0/24 benign false-blocked (0%)**, p50 `0.043 ms`, `0` tokens. | `packages/memory/src/skill-guard/`; `wiki/Architecture/Design-Specs/2026-12-18-skill-write-retrieve-guard.md` |
| **Arc 2 milestone gate** | **Syscall boundary core landed (`#417` + `#419`); 3 residual items open.** `ToolPolicyGate` (`packages/tools/src/governance/tool-policy-gate.ts:107`) enforces fail-closed per-tool allow/deny/approval + atomic `Ref.modify` call/cost budgets inside `ToolService.execute` (`tool-service.ts:31`), wired to `IdentityService.authorize()` and `CostService.checkBudget()` via `.withPolicy()` (`runtime-policy-layer.ts:323`). Still open: `AuditLogger` grant/deny persistence in `ToolPolicyGate`, egress env-flag promotion into `PolicyOptions` (`08` §5.1), config truthfulness (`08` §5.2b), and `GuardrailService.checkOutput` default-on ablation + custom detector API (`08` §5.2). | `packages/tools/src/governance/tool-policy-gate.ts:107`; `packages/runtime/src/runtime-policy-layer.ts:323`; `packages/runtime/src/engine/execute-output-screens.ts:95` |
| **Train 4 Persistent Bot v1 & Cortex Workbench** | **Engine primitives + UI shell landed (`#420`–`#425` + `50e9a0397`..`306494b96`); Gateway/CLI last mile UNWIRED.** Shipped: `BotHomeManifestSchema` + `compileBotHomePolicy` (`#420`), `WorkItem`/`DecisionGate`/`StimulusEvaluated` tables on `runs.db` (`#421`), `StimulusEnvelope` + 6-combinator `StimulusPipeline` + durable `WaitService` (`#422`), `BotLifecycleHooks` + 1-hop `BotSendService` + `WakeupBoundary` (`#423`), Cortex 3-Pane Workbench + Chat left-rail Bot Inbox + inline `DecisionGate` resolution + honest context/policy cards (`#424` + UX slices), `simulateTriggerRule` + `rax trigger simulate` (`#425`). **Gap:** `packages/gateway` and `gateway-runner.ts` have `0` callers into Train 4 services, and `apps/cli/src/commands/trigger.ts:292` omits `ruleConfig`. | `packages/runtime/src/bot-home-policy.ts`; `packages/runtime/src/services/{run-ledger-facts,stimulus-pipeline,wait-service,bot-lifecycle-hooks,bot-send,wakeup-boundary,stimulus-simulator}.ts`; `apps/cli/src/commands/trigger.ts:292` |
| **`_enableReasoning` default** | `false` (`packages/runtime/src/builder.ts:456`) — gates reasoning extras only; `reactKernel` is the sole agent loop for every builder (§6.1). | `packages/runtime/src/builder.ts:456` |
| **Ledger declared-orphan baseline** | `ORPHAN_BASELINE=()` (empty) | `scripts/check-orphans.sh:43` |
| **Strategy codebase size (`packages/reasoning/src/strategies/`)** | **62 non-test `.ts` files, `13,641 LOC`** recursively (`11` top-level non-test `.ts` files = `5,635 LOC` + `51` subdirectory non-test `.ts` files across `substrate/`, `budget/`, `planning/`, `plan-execute/`, `blueprint/`, `code-action/`, `reflexion/` = `8,006 LOC`; plus `9` `.test.ts` files = `1,119 LOC` → `71` total files, `14,760 LOC`). *(Correction to 2026-12-16 table: `5,635 LOC` counted only top-level `strategies/*.ts`.)* | `find packages/reasoning/src/strategies -name '*.ts' ! -name '*.test.ts' \| xargs wc -l` → `13641 total` |
| **§6 Architecture smells (`6.1`–`6.11`)** | **9 of 11 RESOLVED** (`6.1`, `6.2` `#407`, `6.3` `#397`/`#401`/`#386`, `6.4` + `#385` comment fix, `6.5`, `6.6`, `6.8`, `6.9`, `6.11`). **2 OPEN:** `6.7` (`turn-operations.ts:308-328` discards `runPerIterRecall`; `goal_state` cross-tier lift open) and `6.10` (**9** config representations; `createRuntime` vs `createLightRuntime` verified still separate at `runtime.ts:255` and `runtime.ts:901`). | Detailed verification in §2.2 and §5.1 below |
| **Kernel overhead comparator** | **"Reasoning extras off" accepted floor** (owner ruling 2026-12-16, item 31); raw `messages.create` overhead unmeasured. | `09-UNIFIED-PROGRAM.md` §4 ruling |

### 2.1 Post-`v0.22.0` Delivery Record (`v0.22.0..origin/dev`, 53 Commits Mapped by Strand)

| Strand | Shipped on `dev` Since `v0.22.0` (2026-12-17 → 2026-12-19) | Commits / PRs |
|---|---|---|
| **K — Kernel & Convergence** | **Step 2 closed end-to-end (C7, `6.2`, `6.3`):** A2A `tasks/cancel` interrupts active run via scoped `FiberMap` + `AbortSignal` (`#397` `#383`, S1); `execute-stream.ts` producer moved from `forkDaemon` to stream-owned scope (`#401`, S2); `deriveTaskOutcome` projects reconciled `TerminalOutcome` + `RunLedger` `tool-invocation` entries, deleting `builder/helpers.ts` `reasoningSteps` reconstruction (`#407`, S3). `BackgroundWork` registry joins detached memory-flush and learning fibers on `dispose()` (`#386` `#382`). Root-cause fixes for empty-arg recovery, listed-entity false positives, orphaned traces (`#412`), input-prefetch path/hyphen exclusions (`#380`, `#396`), Ollama malformed tool-arg JSON recovery (`#411`), and pulse loop detection on kernel action steps (`#405`). Bedrock + `.withModel({ cacheSystemPrompt })` explicit prompt-cache breakpoints (`#377`, `#393`). | `#377`, `#380`, `#385`, `#386`, `#391`, `#393`, `#396`, `#397`, `#401`, `#405`, `#407`, `#411`, `#412` |
| **P — Product (Arc 2 + Train 4 + Cortex)** | **Arc 2 slices 2–3:** fail-closed `ToolPolicyGate` in `ToolService.execute` (`#417`) and `.withPolicy()` wiring `ToolPolicyGate`, `IdentityService`, `CostService`, and `BotLifecycleHooks.runOnEscalate` (`#419`).<br>**Train 4 slices 1–5 + 4.1:** `BotHome` manifest & compiler (`#420`), `WorkItem`/`DecisionGate`/`StimulusEvaluated` facts on `runs.db` (`#421`), `StimulusEnvelope` + `StimulusPipeline` + `WaitService` (`#422`), `BotLifecycleHooks` + 1-hop `BotSendService` + `WakeupBoundary` (`#423`), Cortex Bot Inbox projection (`#424`), `simulateTriggerRule` + `rax trigger simulate` (`#425`).<br>**Cortex 3-Pane Workbench:** app-wide 3-pane shell, collapsible `ActivityRail`, Chat left-rail Inbox & Bots group, inline `DecisionGate` approve/deny/answer, queued steering card + inline compaction (`#408`, `#413`), honest context popover + ledger policy/budget card, `ChatPanel` decomposed `<800 LOC`. | `#408`, `#413`, `#416`, `#417`, `#419`, `#420`, `#421`, `#422`, `#423`, `#424`, `#425`, `50e9a0397`..`306494b96` |
| **T — Truth, Safety & Tooling** | **P1 learning-evidence split** (`#403`). **P2 skill write/retrieve guard spike** (`#414`, unwired). **P3 memory-flush token accounting & Q3–Q6 repo audit** (`#406`). `rax diagnose dossier` ranking harness-attributable failures (`#398`). `context.harnessTail` trace recording (`#381`). Provider-agnostic warden persistent memory (`#364`, `#415`). Explicit CI build + docs prerender job (`#402` `#374`), recaptured golden traces (`#388`, `#400`), refreshed model price snapshot (`#395`), Effect floor `^3.15.0` (`#389`). | `#364`, `#373`, `#381`, `#384`, `#388`, `#389`, `#390`, `#392`, `#395`, `#398`, `#399`, `#400`, `#402`, `#403`, `#404`, `#406`, `#409`, `#410`, `#414`, `#415` |

### 2.2 Verification of Closed Smells `6.2` and `6.3` (and Stale Citations Fixed)

- **`6.2` (C7 — One Terminal Truth) is RESOLVED:** `packages/runtime/src/engine/finalize/derive-outcome.ts:96-163` (`deriveTaskOutcome`) reads the kernel's single folded `ReconciledOutcome` via `readReconciledOutcome` (`packages/runtime/src/engine/finalize/terminal-outcome-read.ts:214`). Tool-call receipts come from `RunLedger` `tool-invocation` entries via `deriveMetadataToolCalls` (`derive-outcome.ts:309-325`, excluding `sub-agent:*` synthetic actors). Post-synthesis deliverable checks regrade `OutputContains` deliverables against `ReconciledOutcome.deliverables` via `reconcileDeliverablesForOutput` (`terminal-outcome-read.ts:178-197`) without re-compiling `RunContract`. `deriveReceiptDeliverables`, `deriveFromSteps`, and runtime `compileRunContract` in `packages/runtime/src/builder/helpers.ts` are deleted. Non-kernel short-circuits (semantic-cache hit, pre-kernel guardrail block) take an explicit documented branch (`derive-outcome.ts:138-162`: `toolCalls: []`, `deliverables: undefined`, `goalAchieved` from `terminatedBy`).
- **`6.3` (Detached Stream Producer) is RESOLVED:** `/usr/bin/grep -n "forkDaemon" packages/runtime/src/engine/execute-stream.ts` returns **0 matches**; abandoning an async stream consumer stops the producer fiber (`packages/runtime/tests/stream-consumer-close-stops-producer.test.ts`). `A2AHttpServer` manages task fibers in a scoped `FiberMap` (`packages/a2a/tests/a2a-cancel-interrupts-run.test.ts`); `packages/a2a/src/server/task-handler.ts:132` retains `forkDaemon` solely as an optional-parameter backward-compatibility fallback when called directly without a server `FiberMap`. Minor non-critical residuals noted for hygiene: `packages/reasoning/src/strategies/adaptive.ts:703` (`judgmentClassifyShadow`, untracked shadow daemon), `run-cost.ts:156`, `human-gate.ts:473`, and streaming `_pendingDebriefs` registration.
- **`6.4` Stale Comment Fixed:** `packages/reasoning/src/kernel/capabilities/act/tool-observe.ts:642` was corrected in PR `#385` (`c58243d44`).
- **`6.7` Citation Drift:** `iterate-pass.ts` was decomposed to 235 LOC; the live discarded per-iteration recall site is now `packages/reasoning/src/kernel/loop/turn-operations.ts:308-328` calling `runPerIterRecall` (`packages/reasoning/src/kernel/loop/iterate-recall-seam.ts:15-45`).

---

## 3. Deep `Strategy->Policy` (C6 / Phase 7) Code Audit

### 3.1 Why `09` §8's Deferral Predicate Has Flipped

`09-UNIFIED-PROGRAM.md` §8 currently states:

> *"Strategy merging as near-term work. 7,628 LOC across 8 strategies is real duplication, but it is lifecycle duplication that Steps 2–3 remove structurally. Merging first would hand-edit code that convergence deletes."*

And `wiki/Architecture/Design-Specs/2026-07-22-cross-cutting-cascade-design.md` (§5) identified four prerequisites before strategies could collapse into thin policies over the kernel:
1. One reasoning kernel (`6.1`, Step 1) — **DONE** (`be71c87b`, `e36cd897`).
2. One tool execution boundary (`6.4`–`6.6`, Step 3) + fail-closed syscall policy (`ToolPolicyGate`) — **DONE** (`#332`, `#417`, `#419`).
3. One terminal outcome & scoped stream lifecycle (`6.2`–`6.3`, Step 2) — **DONE** (`#386`, `#397`, `#401`, `#407`).
4. One strategy execution trajectory substrate (`StrategyRun`) — **DONE** (`packages/reasoning/src/strategies/substrate/strategy-run.ts`, 994 LOC, + `RunEnvelope` in `packages/reasoning/src/kernel/envelope/run-envelope.ts`, 388 LOC). Every strategy (`reactive`, `direct`, `adaptive`, `reflexion`, `tree-of-thought`, `plan-execute`, `blueprint`, `code-action`) already executes inside `runStrategy(...)` and exits through `finalizeStrategyResult`.

Because Steps 1–3 and `StrategyRun` are finished, **waiting no longer deletes the remaining duplication in `strategies/`**. Worse, leaving 4,400 LOC of bespoke plumbing in place is actively harboring live divergence bugs (detailed in §3.3) that would be multiplied across multi-agent workers if Arc 3 opened first.

### 3.2 Complete 62-File Census of `packages/reasoning/src/strategies/` (`13,641 LOC`)

Every non-test `.ts` file under `packages/reasoning/src/strategies/` (62 files, `13,641 LOC`; excluding 9 `.test.ts` files totaling `1,119 LOC`) was read in full and partitioned into three exact line-counted buckets:

- **Substrate / Shared Algebra (`3,942 LOC`, `28.9%`):** Already-converged shared substrate (`StrategyRun`, terminal acceptance, iteration-cap math, DAG plan data structures, Worker sandbox IPC runtime). Keep and harden.
- **Pure Composition & Prompt Policy (`5,299 LOC`, `38.8%`):** Genuine algorithmic differentiation (single-pass ReAct, generate→critique→improve, BFS beam tree search, wave DAG refinement, verified parallel DAG execution, TypeScript code-mode synthesis, task routing). Keep as declarative/composable policies.
- **Eliminable Bespoke Plumbing & Duplication (`4,400 LOC`, `32.3%`):** Hand-plumbed `StrategyInput`/`CrossCuttingInput` prop-drilling, duplicate DAG executors (`plan-execute/step-executor.ts` vs `blueprint/worker.ts`), copy-pasted outer-loop RI entropy scoring (`tree-of-thought.ts` vs `plan-execute/reflection-entropy.ts`), manual Worker tool-policy/event bypasses (`code-action.ts`), `ReasoningStep` string/pair scraping (`reflexion/completed-actions.ts`), and manual per-pass budget subtraction (`budget/remaining-budget.ts`).

#### Directory Rollup

| Directory | Non-Test Files | Total LOC | Substrate / Algebra | Pure Policy | Eliminable Plumbing |
|---|---:|---:|---:|---:|---:|
| `strategies/` (top-level) | 11 | 5,635 | 173 | 2,860 | 2,602 |
| `strategies/substrate/` | 5 | 1,384 | 1,384 | 0 | 0 |
| `strategies/budget/` | 4 | 381 | 267 | 0 | 114 |
| `strategies/planning/` | 14 | 2,023 | 1,393 | 530 | 100 |
| `strategies/plan-execute/` | 11 | 1,967 | 77 | 1,040 | 850 |
| `strategies/blueprint/` | 4 | 1,084 | 0 | 586 | 498 |
| `strategies/code-action/` | 12 | 1,014 | 648 | 223 | 143 |
| `strategies/reflexion/` | 1 | 153 | 0 | 60 | 93 |
| **Grand Total** | **62** | **13,641** | **3,942 (28.9%)** | **5,299 (38.8%)** | **4,400 (32.3%)** |

#### Per-File Audit Breakdown (All 62 Files)

| File (relative to `packages/reasoning/src/strategies/`) | LOC | Sub. | Policy | Plumb. | Audit Verdict & Exact Plumbing / Divergence |
|---|---:|---:|---:|---:|---|
| `reactive.ts` | 351 | 0 | 75 | 276 | Single-pass `reactKernel` policy (75 LOC); 276 LOC is `ReactiveInput` (105 LOC), fallback schema stubbing (`:145-166`), memory fencing, and `KernelInput` literal assembly (`:192-279`). |
| `direct.ts` | 243 | 0 | 25 | 218 | Clamps `maxIterations` to `1..3` with `strategySwitching` disabled, then duplicates `reactive.ts` plumbing verbatim. Collapses to a 25-LOC policy preset over `executeReactive`. |
| `adaptive.ts` | 729 | 0 | 410 | 319 | Heuristic/LLM task classifier + cost-budget downgrade + `reactive` fallback. 319 LOC is `AdaptiveInput` (62 LOC), sub-strategy prop forwarding, untracked `Effect.forkDaemon` shadow call (`:703`), dropped failed-attempt `runLedger` on fallback (`:376`), and 4-way overlap with `compileHarnessPlan` / RI `bandit` / mid-run switching. |
| `reflexion.ts` | 821 | 0 | 490 | 331 | Generate → critique → improve multi-pass policy. 331 LOC is `ReflexionInput`/`CrossCuttingInput` assembly, local `evaluateTerminalGate` + `judgeStrategyDelivery` re-wiring (`:484-530`), and manual `enforceQualityGate` backfill (`:314-328`, `:604-611`). |
| `tree-of-thought.ts` | 904 | 0 | 580 | 324 | Phase 1 BFS beam expansion/scoring/pruning + trivial-task short-circuit + Phase 2 `reactKernel` execution. 324 LOC includes `TreeOfThoughtInput`, **83 LOC copy-pasted outer-loop RI entropy block (`:624-706`) missing `EventBus` `EntropyScored`/`InterventionDispatched` emissions**, and manual snapshots. |
| `plan-execute.ts` | 735 | 0 | 430 | 305 | Plan → wave execute → reflect/refine → synthesize loop. 305 LOC is `PlanExecuteInput` (88 LOC), manual `forbiddenToolsFromContract` pre-derivation (`:207`), `PlanStoreService` `as unknown as` persistence (`:281-283`), manual `emitKernelStateSnapshot` ×2, and cumulative budget checks. |
| `blueprint.ts` | 825 | 0 | 460 | 365 | PLAN → VERIFY → parallel/sequential WAVE EXECUTE → SOLVE loop. 365 LOC is `BlueprintInput`, **reactive degrade when `approvalGate.shouldGate` is present (`:209-221`)**, duplicated patch-retry & step-ledger reconstruction (`:431-536`), and duplicated SOLVE synthesis (`:710-748`). |
| `code-action.ts` | 783 | 0 | 390 | 393 | Plan → TypeScript codegen → Worker sandbox → verify → repair loop. 393 LOC is `CodeActionInput`, custom Worker-to-`ToolService` closure (`:253-321`) re-implementing `evaluateToolPolicy` + `toolCallBudget.reserve` + `sandboxCallEvents` + `subAgentResultForDisplay`, manual `ReasoningStep` pair fabrication (`:443-495`), and manual `emitToCompose` (`:503-526`). |
| `structured-steps.ts` | 143 | 143 | 0 | 0 | Pure typed `ReasoningStepData` payload constructors. Keep. |
| `adaptive-judgment-questions.ts` | 71 | 0 | 0 | 71 | Shadow-only `JudgmentService` spec used only by `adaptive.ts:703`. 2026-09-23 shadow exit gate reported 0 inverted sites; wire or delete. |
| `memory-fence.ts` | 30 | 30 | 0 | 0 | Wraps bootstrap memory in `<retrieved_memory>` untrusted-data fence. Keep; align tag convention with `StimulusEnvelope`/`WakeupBoundary`. |
| `substrate/strategy-run.ts` | 994 | 994 | 0 | 0 | Converged `StrategyRun` lifecycle (`runStrategy`, `runKernelPass`, `runAnswerPass`, `runCritiquePass`, `finalizeStrategyResult`, `emitTerminalDecision`). Core C6 substrate. |
| `substrate/unread-results.ts` | 197 | 197 | 0 | 0 | Shared unread tool-result salvage & final-synthesis recovery across strategies. Keep. |
| `substrate/checklist-terminal.ts` | 76 | 76 | 0 | 0 | Shared contract/advisory checklist terminal projection. Keep. |
| `substrate/answer-pass-error.ts` | 62 | 62 | 0 | 0 | Typed `StrategyAnswerPassError` tagging. Keep. |
| `substrate/answer-acceptance.ts` | 55 | 55 | 0 | 0 | Shared `acceptAnswer` post-condition + substantive check. Keep. |
| `budget/iteration-cap.ts` | 141 | 141 | 0 | 0 | Shared `deriveIterationCap` / contract minimum floor algebra. Keep. |
| `budget/iteration-budget.ts` | 102 | 102 | 0 | 0 | Shared multi-pass `derivePassMaxIterations` allocator. Keep. |
| `budget/remaining-budget.ts` | 94 | 24 | 0 | 70 | Subtracts spent tokens/iterations per sub-pass because kernel `Arbitrator` reads per-pass `state.tokens` instead of `RunScope` `CurrentRunBudget`. |
| `budget/run-budget-spend.ts` | 44 | 0 | 0 | 44 | Per-pass delta accumulator workaround for the same `Arbitrator` gap. |
| `planning/plan-prompts.ts` | 514 | 0 | 514 | 0 | Shared tier-aware JSON planning/patching prompt builders for `plan-execute` and `blueprint`. Keep. |
| `planning/plan-mutation.ts` | 245 | 245 | 0 | 0 | Pure `Plan` immutability/patch/wave transitions. Keep. |
| `planning/plan-text.ts` | 192 | 92 | 0 | 100 | JSON extraction (92 LOC) + `stripDeadStorageHints` regex scaffolding (100 LOC) compensating for prompt leakage. |
| `planning/plan-checklist.ts` | 155 | 155 | 0 | 0 | Projects `Plan.steps` onto `RunLedger` `checklist-item` facts. Keep. |
| `planning/fanout-split.ts` | 153 | 153 | 0 | 0 | Pure deterministic fan-out step splitter. Keep. |
| `planning/plan-refs.ts` | 145 | 145 | 0 | 0 | `{{from_step:sN}}` reference parser and topological dependency extractor. Keep. |
| `planning/input-plan.ts` | 130 | 130 | 0 | 0 | Parses pre-supplied or resumed `Plan` structures. Keep. |
| `planning/solve-evidence.ts` | 124 | 124 | 0 | 0 | Shared evidence packager for final SOLVE/SYNTHESIZE pass. Keep. |
| `planning/step-consumers.ts` | 107 | 107 | 0 | 0 | Downstream consumer graph analyzer for step outputs. Keep. |
| `planning/plan-events.ts` | 83 | 83 | 0 | 0 | Typed `PlanCreated`/`PlanStepUpdated` EventBus emitters. Keep. |
| `planning/prior-results.ts` | 67 | 67 | 0 | 0 | Prior-step output context formatter. Keep. |
| `planning/step-evidence.ts` | 55 | 55 | 0 | 0 | Step-level evidence extraction. Keep. |
| `planning/plan-only.ts` | 37 | 37 | 0 | 0 | Shared `RunPosture` `plan-only` short-circuit helper. Keep. |
| `planning/shared-personas.ts` | 16 | 0 | 16 | 0 | Planner/solver system persona constants. Keep. |
| `plan-execute/step-executor.ts` | 544 | 0 | 260 | 284 | 3-kind (`tool_call`/`analysis`/`composite`) executor. 284 LOC is `StepExecutorInput` (55 LOC), manual detach-approval preflight (`:208-243`), synthetic `KernelStateLike` (`:261-275`), and ~70% structural overlap with `blueprint/worker.ts`. |
| `plan-execute/apply-wave.ts` | 253 | 0 | 140 | 113 | Wave state application (140 LOC) + manual step-ledger formatting and `PlanStoreService` persistence boilerplate (113 LOC). |
| `plan-execute/reflection-entropy.ts` | 210 | 0 | 0 | 210 | Bespoke outer-loop RI entropy scorer with fake `syntheticState` and hardcoded `{ high: 0.8, medium: 0.4 }` thresholds; duplicates `tree-of-thought.ts:624-706`. |
| `plan-execute/step-run.ts` | 183 | 0 | 130 | 53 | Per-step retry + budget share derivation (130 LOC) + event boilerplate (53 LOC). |
| `plan-execute/single-analysis.ts` | 168 | 0 | 100 | 68 | 1-step analysis fast-path (100 LOC) + duplicated synthesis/quality-gate plumbing (68 LOC). |
| `plan-execute/plan-enforcement.ts` | 135 | 0 | 65 | 70 | Plan repair pipeline (65 LOC) + synthetic required-tool/quantity step injector (70 LOC) duplicating `blueprint/plan-verify.ts:285-327`. |
| `plan-execute/refine-plan.ts` | 123 | 0 | 123 | 0 | Patch-vs-augment plan refinement policy. Keep. |
| `plan-execute/synthesize.ts` | 107 | 0 | 55 | 52 | Final synthesis policy (55 LOC) + solver call duplicating `blueprint.ts:710-748` (52 LOC). |
| `plan-execute/reflect.ts` | 92 | 0 | 92 | 0 | Deterministic-skip + `runCritiquePass` reflection policy. Keep. |
| `plan-execute/terminal-outcome.ts` | 77 | 77 | 0 | 0 | Pure `StrategyOutcome` mapper. Keep. |
| `plan-execute/rationale-coax.ts` | 75 | 0 | 75 | 0 | Opt-in `RA_RATIONALE_AUDIT` strict retry policy. Keep (or retire with flag review). |
| `blueprint/worker.ts` | 593 | 0 | 240 | 353 | Parallel-safe vs sequential wave splitter (240 LOC) + **353 LOC duplicated `step-executor.ts` dispatch plumbing** (including **live bug at `:365` recording `resolvedArgs` instead of `observe.healedArgs`** and missing detach-approval gate). |
| `blueprint/plan-verify.ts` | 340 | 0 | 255 | 85 | Kahn DAG cycle/ref/tool-heal verifier (255 LOC) + **85 LOC duplicated required-tool/quantity injector (`:285-327`) missing `file-write` target extraction** present in `plan-enforcement.ts:74-83`. |
| `blueprint/finish-open.ts` | 110 | 0 | 50 | 60 | Remainder bridge delegating open `composite`/`analysis` steps back to `plan-execute/step-run.ts` — direct proof the two executors want to be one. |
| `blueprint/progress-format.ts` | 41 | 0 | 41 | 0 | Pure progress text formatters. Keep. |
| `code-action/sandbox.ts` | 187 | 187 | 0 | 0 | Worker thread timeout, memory cap, and RPC host loop. Keep. |
| `code-action/tool-binding.ts` | 121 | 121 | 0 | 0 | Typed TypeScript declaration & RPC proxy generator for callable tools. Keep. |
| `code-action/sandbox-worker.ts` | 107 | 107 | 0 | 0 | Worker execution harness. **Runtime-policy gap (`:81-94`):** uses `Bun.Transpiler` without `node:module` `stripTypeScriptTypes` fallback for Node.js 22.6+. |
| `code-action/result-shape.ts` | 107 | 107 | 0 | 0 | Return-value shape normalizer. Keep. |
| `code-action/sandbox-tool-result.ts` | 92 | 92 | 0 | 0 | Tool result envelope serializer across Worker boundary. Keep. |
| `code-action/answer-synthesis.ts` | 84 | 0 | 84 | 0 | Code-execution output → final answer synthesis policy. Keep. |
| `code-action/approval-scope.ts` | 78 | 0 | 0 | 78 | Rejects `.withApprovalPolicy` on callable tools because Worker bypasses `ToolPolicyGate`/`ToolApprovalGate` async pause. Eliminable once Worker calls shared tool-observe adapter. |
| `code-action/sandbox-tool-events.ts` | 65 | 0 | 0 | 65 | Manual `ToolCallStarted`/`Completed` EventBus emitter compensating for `executeToolAndObserve` bypass. |
| `code-action/code-action-observe.ts` | 55 | 0 | 55 | 0 | Sandbox stdout/error observation formatter. Keep. |
| `code-action/code-action-plan.ts` | 47 | 0 | 47 | 0 | Short pre-codegen plan prompt policy. Keep. |
| `code-action/code-action-reflect.ts` | 37 | 0 | 37 | 0 | Repair prompt builder on sandbox/verification failure. Keep. |
| `code-action/tool-args.ts` | 34 | 34 | 0 | 0 | Positional/object tool-arg normalizer for generated TS calls. Keep. |
| `reflexion/completed-actions.ts` | 153 | 0 | 60 | 93 | Prompt formatting (60 LOC) + `pairToolCalls` scanning `ReasoningStep[]` (`:35-115`) instead of projecting `RunLedger` `tool-invocation`/`tool-result` entries + `ToolService` side-effect metadata. |

### 3.3 Six Concrete Bugs & Architectural Drifts Uncovered in `strategies/`

1. **`blueprint/worker.ts:365` records pre-heal `resolvedArgs` instead of `observe.healedArgs`:** Unlike `plan-execute/step-executor.ts:288` (which records `observe.healedArgs`), `blueprint/worker.ts:365` writes `resolvedArgs` into its step record and replay metadata, breaking replay fidelity whenever `executeToolAndObserve` heals tool arguments.
2. **`blueprint.ts:209-221` silently degrades to `reactive` under detach approval:** Because `blueprint/worker.ts` lacks the 35-LOC detach-approval preflight implemented in `plan-execute/step-executor.ts:208-243`, any `.withApprovalPolicy` detach run configured with `blueprint` silently drops verified DAG execution and falls back to `reactive`.
3. **`tree-of-thought.ts:624-706` vs `plan-execute/reflection-entropy.ts` outer-loop RI split-truth:** Both re-implement `ReactiveIntelligence` outer-loop entropy scoring with fake `KernelState` objects and hardcoded `{ high: 0.8, medium: 0.4 }` thresholds (ignoring `ModelCalibration`), and `tree-of-thought.ts:624-706` fails to publish `EntropyScored` or `InterventionDispatched` to `EventBus`.
4. **`plan-execute/plan-enforcement.ts:62-97` vs `blueprint/plan-verify.ts:285-327` divergent synthetic step injection:** Both synthesize missing required-tool / call-quantity steps, but `plan-enforcement.ts` extracts `file-write` paths from the prompt (`:74-83`) while `plan-verify.ts` injects `{}` args.
5. **`code-action` bypasses `executeToolAndObserve` and Node 22 TypeScript stripping:** `code-action.ts:253-321` hand-rolls tool policy, call budgets, EventBus emissions, and `ReasoningStep` pairs instead of calling a headless `executeToolAndObserve` adapter (forcing `approval-scope.ts` to refuse `.withApprovalPolicy`), and `code-action/sandbox-worker.ts:81-94` relies on `Bun.Transpiler` with no `node:module` `stripTypeScriptTypes` fallback for Node 22.6+.
6. **Four competing strategy routers + three dead `HarnessPlan` fields:**
   - Pre-run deterministic router: `compileHarnessPlan` (`packages/reasoning/src/kernel/policy/harness-plan.ts:169`) + `nominateStrategy` (`strategy-nomination.ts`).
   - Meta-strategy router: `executeAdaptive` (`packages/reasoning/src/strategies/adaptive.ts:127`) running its own `classifySubStrategy` heuristic + LLM fallback.
   - Contextual bandit router: `selectStrategyName` (`packages/reasoning/src/services/strategy-selection.ts:52`) overriding strategy choice when RI `controllerConfig.bandit` is enabled.
   - Mid-run kernel switcher: `enableStrategySwitching` (`packages/reasoning/src/kernel/loop/turn-operations.ts`).
   - Meanwhile, `compileHarnessPlan` computes `budget`, `toolSurface`, and `memoryPosture` (`harness-plan.ts:96-105`), which `packages/reasoning/src/services/reasoning-service.ts:144-169` **never reads** (explicitly admitted in the `harness-plan.ts:75-78` JSDoc).

### 3.4 Split Phase 7 into **Phase 7A (Ahead of Arc 3)** and **Phase 7B (Arc 4)**

`09` C6 ("The flywheel is the policy compiler grown up: Arc 4 + Wave G + Phase 7 are one movement") conflates two distinct operations with completely different risk and dependency profiles:

- **Phase 7A — Structural `Strategy->Policy` Plumbing Elimination (Deterministic Refactor, Zero New Heuristics):** Collapse the `4,400 LOC` of bespoke plumbing into ~`1,100 LOC` of shared substrate extensions (~`3,300` net LOC deleted, shrinking `strategies/` from `13,641` to ~`10,340 LOC`) and fix all 6 bugs/drifts above. **Move AHEAD of Arc 3 (as Train 6).** Gate: deterministic parity tests + H3 regression check (no accuracy drop, no billed-token regression).
- **Phase 7B — Learned Policy Compilation / Flywheel Optimization (Data-Driven Routing & Synthesis):** Contextual bandit / trace-mined policy optimization over `(tier, taskShape, posture)`. **Keep in Arc 4**, strictly gated behind P1's `(cold, warmSameTask, transfer)` + matched-`learningOff` arm (`#403`) and P2's `SkillGuard` (`#414`).

#### Concrete 4-Slice Migration Plan for Phase 7A (`reasoning-warden`)

1. **Slice 7A.1 — Complete `RunEnvelope` & Collapse `direct.ts` (`~680` net LOC removed):** Move the remaining `CrossCuttingInput` fields (`synthesisConfig`, `verificationStep`, `outputFormat`, `taskId`, `modelId`, `temperature`, `memoryContext` fence) onto `RunEnvelope` (`kernel/envelope/run-envelope.ts`) so `buildKernelInput` (`kernel/state/build-kernel-input.ts`) projects every pass without 8 bespoke `*Input` interfaces. Replace `direct.ts` (243 LOC) with a 25-LOC `PassPolicy` preset over `executeReactive`.
2. **Slice 7A.2 — One Unified DAG Wave Executor (`~750` net LOC removed):** Merge `plan-execute/step-executor.ts` (544 LOC) + `blueprint/worker.ts` (593 LOC) + `blueprint/finish-open.ts` (110 LOC), unify `plan-enforcement.ts` + `blueprint/plan-verify.ts` required-tool step injection, and share one SOLVE/SYNTHESIZE helper. Fixes `blueprint/worker.ts:365` (`healedArgs`) and removes `blueprint.ts:209` detach-approval degrade.
3. **Slice 7A.3 — Shared Outer-Loop RI Observer, `RunScope` Budget Arbitrator & Ledger-Backed Completed Actions (`~520` net LOC removed):** Extract one `scoreOuterPass` helper using real `ModelCalibration` thresholds and emitting `EntropyScored`/`InterventionDispatched` (deleting `plan-execute/reflection-entropy.ts` 210 LOC and `tree-of-thought.ts:624-706` 83 LOC); teach kernel `Arbitrator` to read `RunScope` `CurrentRunBudget` directly (retiring `budget/remaining-budget.ts` and `budget/run-budget-spend.ts`); rebase `reflexion/completed-actions.ts` onto `RunLedger` `tool-invocation`/`tool-result` entries.
4. **Slice 7A.4 — Single `HarnessPlan` Router + `code-action` Headless `executeToolAndObserve` Adapter (`~450` net LOC removed):** Fold `adaptive.ts`'s pre-run routing into `compileHarnessPlan` (`adaptive` becomes `strategy: "auto"` invoking `compileHarnessPlan` + single-hop fallback while preserving the failed attempt's `RunLedger` facts), wire or delete `HarnessPlan`'s 3 dead fields (`budget`, `toolSurface`, `memoryPosture` — feeding Step 4 Tier Profiles) and `adaptive-judgment-questions.ts`, route `code-action` Worker RPC calls through a headless `executeToolAndObserve` + `ToolPolicyGate` adapter (enabling `.withApprovalPolicy` in `code-action` and deleting `approval-scope.ts` + `sandbox-tool-events.ts`), and add `node:module` `stripTypeScriptTypes` fallback in `sandbox-worker.ts:81`.

---

## 4. Revised Unique Positioning & Core Pillars (December 2026)

### 4.1 Brutally Honest Competitive Landscape Matrix (Dec 2026)

Synthesizing the December 2026 landscape reports (`2026-12-17-rsi-and-frontier-reasoning.md`, `2026-12-19-train4-persistent-bot-convergence.md`, `2026-12-19-train4-stimulus-hooks-triggers.md`) against our audited codebase:

| Platform / Framework | Primary Strength | Structural Blind Spot Reactive Agents TS Exploits |
|---|---|---|
| **Anthropic Claude Managed Agents & Claude Agent SDK** | First-party Claude caching, remote container sandboxes, hosted persistent sessions | **Closed model/cloud lock-in** (Managed Agents); SDK is single-session developer-loop scaffolding with no local 4B–14B calibration, no typed `RunContract`/deliverable verifier, no counterfactual trigger simulator, and no self-hosted proof receipts. |
| **OpenAI Agents SDK / Responses API & Codex App** | Native OpenAI hosted tools, background mode, Codex Git worktree UX | **Provider-coupled state & cloud runtime**; weak/broken behavior on small local open-weight models; no Effect-typed deterministic replay or lift/safety bench gate. |
| **LangGraph 1.x / LangChain Deep Agents** | Mature checkpointed state graphs, large Python/JS ecosystem, LangSmith SaaS | **Graph-authoring boilerplate** even for standard loops; deep observability and eval workflows funnel into proprietary **LangSmith SaaS**; no self-aware entropy/calibration kernel adapting harness posture from 4B Ollama to frontier Claude. |
| **Mastra (`v1.88+`)** | Broad TypeScript battery (workflows, RAG, memory, templates, Studio) | **Breadth-first glue without a self-aware kernel or proof instrument:** no calibrated local-to-frontier harness, no single `RunLedger` C1 truth spine uniting persistent bot triage (`WorkItem`/`DecisionGate`/`StimulusEvaluated`) with signed receipts, no `rax diagnose` attribution engine, and no `ablation-warden` lift gate preventing prompt bloat. |
| **PydanticAI (`v2.80+`)** | Best-in-class Python schema ergonomics & Temporal/DBOS durable adapters | **Python-only**; delegates durability, stimulus triage, inbox UX, and governance to external engines you must stitch and operate yourself. |
| **OpenHands V1** | Strong SWE-bench coding specialist container runtime | **Single-domain coding container specialist** — not an embeddable TypeScript library, modality-neutral runtime, or persistent multi-stimulus bot OS. |
| **OpenClaw** | Viral self-hosted personal assistant UX (20+ messaging channels, `SOUL.md`) | **Security, cost, and reliability nightmare:** polling `HEARTBEAT.md` burns frontier LLM tokens while idle; untrusted community skills suffer prompt-injection and tool-exfiltration (`ClawHavoc` threat class); lacks fail-closed `ToolPolicyGate`, `StimulusEnvelope` vouched/untrusted fencing, `WakeupBoundary`, or `SkillGuard`. |
| **Nous Hermes Agent** | Self-improving Python CLI/messaging bot with skill synthesis + trajectories | **Ungated self-modification & Python runtime:** synthesizes skills without a zero-token `SkillGuard` (`P2`) or 3-number `(cold, warmSameTask, transfer)` learning gate (`P1`), risking SAFEEVOLVE-style skill misevolution, and lacks typed Effect service composition or a local 3-pane visual workbench. |

### 4.2 What Reactive Agents TS Must NOT Compete On

1. **Do NOT build hosted cloud sandboxes or proprietary SaaS telemetry** against Anthropic, OpenAI, or LangSmith. Stay **100% open-source, self-hosted, single-SQLite (`runs.db` + `memory.db`), OpenTelemetry GenAI native (`#340`)**.
2. **Do NOT enter a 50-connector integration or 10-workflow-backend adapter arms race** against Mastra or n8n. Use **MCP v2 (`#347`)** for tool reach and keep durability native on C1 `RunStore`.
3. **Do NOT ship polling LLM heartbeats or ungated self-modifying skills** like OpenClaw or Hermes. Every idle tick must cost **0 LLM tokens** unless a deterministic `StimulusPipeline` rule passes, and every synthesized skill must clear `SkillGuard` (`P2`) + `LearningGate` (`P1`).

### 4.3 The Four Irreplaceable Pillars of Reactive Agents TS

When someone asks *"Why choose Reactive Agents TS in 2027 over Claude Agent SDK, Mastra, LangGraph, or OpenClaw?"*, the answer is four interlocking capabilities that **only work because they share one Effect-TS kernel and one C1 `RunLedger`**:

1. **Pillar 1 — Self-Aware, Tier-Calibrated Kernel (Local 4B to Frontier):** One composable Effect-TS `reactKernel` that adapts tool-schema disclosure, output recovery, thinking posture, entropy intervention, and verification from a 4B local Ollama tool-caller to frontier Claude/GPT/Gemini — without rewriting user agent code.
2. **Pillar 2 — Zero-Token Reactive Stimulus & Governed Persistent Bot OS:** Agents graduate from ephemeral `agent.run(prompt)` functions into persistent, event-driven workers governed by a declarative `BotHome` manifest (`bot-home-policy.ts`), an injection-fenced `StimulusEnvelope` + 6-combinator zero-token `StimulusPipeline` (`dedupe`, `debounce`, `edgeTrigger`, `precheck`, `quietHours`, `cancelOn`), Restate-style durable `WaitService` suspensions (zero memory/fiber cost while parked), fail-closed `ToolPolicyGate` syscall budgets (`#417`/`#419`), role-spoofing-proof `WakeupBoundary`, and single-hop `bot:send` loop immunity (`#423`). **It delivers OpenClaw/Hermes autonomy with enterprise syscall safety and zero idle LLM burn.**
3. **Pillar 3 — Proof-Carrying Truth Spine (Receipts + `rax diagnose` + Counterfactual Simulation + Bench Gates):** Every run, tool grant/deny, stimulus suppression, and deliverable check projects from one `RunLedger` into tamper-evident receipts, deterministic cassette replay (`withReplayLLM`), root-cause failure attribution (`rax diagnose cause` / `dossier` `#398`), zero-token trigger backtesting (`rax trigger simulate` `#425`), and three mathematical promotion gates (`LiftGate`, `SafetyGuardGate`, `LearningGate` `#403`). **No capability is default-on without proof.**
4. **Pillar 4 — Zero-SaaS Local Cortex 3-Pane Workbench:** A self-hosted desktop-grade operational console (`apps/cortex`) — **Left Rail** (Bots, Sessions, `Needs You` Inbox over `WorkItem`/`DecisionGate`), **Center** (Live chat/stream with inline `DecisionGate` approve/deny/answer, steering, compaction), and **Right Inspector** (`RunLedger` timeline, honest billed-token/cache breakdown, policy/budget card, `rax diagnose` view) — reading the exact same `runs.db` SQLite store with zero cloud lock-in.

---

## 5. Deep Audits: §6.10 Config Convergence, §2 Invariants, and Brutally Honest Framework Gaps

### 5.1 §6.10 Config & Wither Convergence: Thin-Sugar AST over Big-Bang Refactor

`09` §6.10 marked two facts `UNVERIFIED`: whether configuration still had seven representations, and whether `createRuntime` and `createLightRuntime` still built separate layer graphs. **Both are now verified against `origin/dev`:**

- **`createRuntime` (`packages/runtime/src/runtime.ts:255`) and `createLightRuntime` (`packages/runtime/src/runtime.ts:901`) ARE still separate layer-assembly functions** (`RuntimeOptions` at `runtime-types.ts:139` vs `LightRuntimeOptions` at `runtime-types.ts:964`), sharing extracted leaf helpers (`judgment-layer.ts`, `observability-engine-fields.ts`) but maintaining parallel top-level assembly.
- **Configuration has grown from 7 to 9 representations:**
  1. `ReactiveAgentBuilder` private `_*` fields (`packages/runtime/src/builder.ts:456`, 89 withers)
  2. `BuilderState` (`packages/runtime/src/builder/withers/_state.ts:68`)
  3. `BuilderRuntimeStateView` (`packages/runtime/src/builder/build-effect/runtime-construction.ts:126`, accessed via `self as unknown as BuilderRuntimeStateView`)
  4. `RuntimeOptions` (`packages/runtime/src/runtime-types.ts:139`)
  5. `LightRuntimeOptions` (`packages/runtime/src/runtime-types.ts:964`)
  6. `ReactiveAgentsConfig` (`packages/runtime/src/types.ts:787`)
  7. `AgentConfigSchema` + hand-written `serializeBuilder` / `config-calls` (`packages/runtime/src/agent-config.ts`, `builder/to-config.ts:175`, `builder/config-calls.ts`)
  8. Open Agent Spec `26.1.2` `Agent` document (`packages/runtime/src/agent-spec.ts:53`, `loadAgentFile` at `:830`)
  9. **NEW (`#420`):** `BotHomeManifestSchema` (`packages/runtime/src/bot-home-policy.ts:200`, `BOT_HOME_SCHEMA_VERSION = 1`) — currently standalone with **no bridge** to `AgentConfigSchema` or `agent-spec.ts`!

#### Recommended §6.10 Strategy: Thin-Sugar Withers + Unified Spec AST (No Big-Bang Break)

A big-bang deletion or signature rewrite of 89 public builder withers would break every user, example, doc page, and test in the monorepo for zero runtime accuracy or token gain. Instead, converge **underneath** the fluent API in four disciplined rules:

1. **Freeze `WITHER_CEILING = 89` (`builder-wither-ratchet.test.ts:56`) as a hard downward-only ratchet.** New capabilities extend options on existing cohesive entry points (`.withPolicy(...)`, `.withReasoning(...)`, `.withMemory(...)`, `.withGateway(...)` / `.withBotHome(...)` replacing `.withEvents()` no-op so net count stays `≤89`).
2. **Make `AgentConfigSchema` (with an optional `botHome?: BotHomeManifest` slice) the single canonical internal AST.** Each `.withX(...)` wither becomes a **1-line pure reducer mutating an internal `AgentConfig` draft** (`this._spec = patchSpec(this._spec, ...)`). This retires representations **1 (`_*` private fields), 2 (`BuilderState`), 3 (`BuilderRuntimeStateView`), and half of 7 (hand-written `serializeBuilder` in `to-config.ts`)** without breaking a single caller!
3. **One `compileAgentRuntimeLayer(spec: AgentConfig)` compiler** produces `RuntimeOptions`, and `createLightRuntime` becomes `compileAgentRuntimeLayer({ ...spec, profile: "light" })` — retiring representation **5 (`LightRuntimeOptions`)** and eliminating full-vs-light layer drift.
4. **Bi-directional lossless codecs at the file boundary:** `AgentConfig <-> Open Agent Spec 26.1.2` (`agent-spec.ts`) and `BotHome directory (bot.yaml + SOUL.md + policies + triggers) -> AgentConfig`. Simultaneously finish the remaining 19 `UNOBSERVABLE-DETERMINISTIC` behavioral seam proofs (`#213` batches 3 & 4) and `08` §5.2b config truthfulness (reject unknown keys, warn on inert combinations).

### 5.2 Codifying §2 Program Invariants: Lift Rule + Safety-Guard Rule + Learning Rule + Cost/Token Invariants

`09` §2 currently codifies only the **Lift Rule** (`≥3pp` accuracy AND `≤15%` billed-token overhead). That left two blind spots discovered in December 2026: (a) defensive security/integrity guards (like `SkillGuard` `#414`, `WakeupBoundary` `#423`, `ToolPolicyGate` `#417`) exist to block attacks rather than boost benign task accuracy, and (b) cross-run learning mechanisms (`adaptive-calibration`, `memory-flush`, skill synthesis) were previously scored on single-pass aggregates that mixed cold burn-in with warm reuse.

We propose codifying three sibling rules and four concrete token/cost invariants in `09` §2:

1. **The Safety-Guard Rule (`item 46`, NEW in `09` §2):** A defensive guard (prompt-injection fence, skill write/retrieve guard, policy/egress screen, loop/spoof breaker) qualifies for **default-on** without clearing `+3pp` task accuracy iff it proves ALL FOUR legs on a committed red/benign corpus + H3 check:
   - **No accuracy regression** (`Δaccuracy ≥ 0.0pp` within noise floor on benign H3 tasks);
   - **Zero LLM token overhead** (`0` extra LLM calls and `0` billed-token overhead on benign runs; p95 deterministic wall-time `≤5 ms` per check);
   - **`≥95%` catch rate** on the committed adversarial/unsafe fixture corpus covering its named threat classes;
   - **`≤5%` false-block rate** on the committed benign corpus (`SkillGuard` `#414` achieved `100%` catch / `0%` false-block / `0.043 ms` p50).
   Every block/quarantine MUST emit a typed `RunLedger` / `TraceEvent` fact readable by `rax diagnose`.
2. **The Learning-Evidence Rule (`P1`, PR `#403`, NEW in `09` §2):** Any cross-run memory, calibration, skill-synthesis, or policy-compilation mechanism (Phase 7B / Arc 4) MUST report **three separate numbers** against a **matched `learningOff` arm** (`packages/benchmarks/src/gate/learning.ts`): (1) `cold` (burn-in cost & accuracy), (2) `warmSameTask` (memorization/caching check), and (3) `transfer` (held-out task lift). Promotion requires **`transfer` lift passing the §2 Lift Rule (`≥3pp`, `≤15%` billed tokens including amortized write/flush tokens)** and **no `cold` regression `>2pp`**. Incomplete splits cannot pin baselines.
3. **Four Concrete Token & Cost Efficiency Invariants (NEW in `09` §2):**
   - **Invariant T1 — Billed Tokens per Solved Task (`BTpS`) reported on every bench verdict:** Report `BTpS = totalBilledTokens / solvedTasks` alongside per-run mean billed tokens so retries, repairs, and failed runs cannot hide behind cheap failures.
   - **Invariant T2 — Zero-Token Idle Discipline for Persistent Bots:** A persistent bot (`Gateway` / `BotHome`) with no stimulus clearing `StimulusPipeline` + `preWake` MUST consume **0 LLM calls and 0 billed tokens**. LLM-polling heartbeat loops are forbidden by architecture.
   - **Invariant T3 — Prompt-Cache Prefix Integrity Floor:** On cache-capable providers (Anthropic, OpenAI, Bedrock `#377`, Gemini) across runs with `≥3` kernel iterations, **system + tool-schema prefix hash stability MUST remain `100%` within a pass** unless a dynamic tool-disclosure event explicitly fires (`W2` prefix/surface hashes). Any mechanism mutating the system prefix mid-pass fails review automatically (`PendingGuidance` stays in the designated volatile guidance slot or turn tail per Pitfall 9 / `#355` fix `#370`).
   - **Invariant T4 — Zero Unaccounted Out-of-Band LLM Calls:** Every `llm.complete` / `llm.stream` call executed during `bootstrap`, `kernel`, `finalize`, `memory-flush`, `debrief`, or `judgment` MUST flow through `RunScope` cost accounting and emit `LLMRequestCompleted`. *(Closes the live P3 bug uncovered in `#406`: `packages/runtime/src/engine/phases/memory-flush.ts:105` calls `llm.complete` outside `ReasoningService`, recording `0` tokens on `AgentResult.metadata.tokensUsed` and `RunReceipt`.)*

### 5.3 Brutally Honest Audit: What Is Still Weak, Redundant, or Missing

| Category | Exact Live Finding (`origin/dev` @ `d6537dcbc`) | Severity & Recommended Fix |
|---|---|---|
| **1. Split Truth / Unwired Last Mile** | **Train 4 (`#420`–`#423`) is completely unwired from `packages/gateway` and `gateway-runner.ts`.** `packages/gateway/src/**` and `packages/runtime/src/agent/{gateway-runner,execute-event}.ts` contain **0 imports** of `StimulusEnvelope`, `StimulusPipeline`, `compileBotHomePolicy`, `WaitService`, `WakeupBoundary`, or `BotSendService`. Live `.withGateway()` runs write **0** `StimulusEvaluated` or `WorkItem` rows to `runs.db`, so Cortex's new Bot Inbox (`#424`) is empty unless populated by tests or manual SQLite writes. | **CRITICAL (Train 4.2 — Top Priority).** Route every `Gateway` webhook/cron/heartbeat/channel event through `StimulusEnvelope -> StimulusPipeline -> preWake -> WakeupBoundary -> WorkItem`, and expose `rax bot init/start/status` + `.withBotHome()`. |
| **2. Incomplete CLI Instrument** | **`rax trigger simulate` (`apps/cli/src/commands/trigger.ts:190-241`, `:292`) cannot simulate a candidate trigger rule.** `simulateTriggerRule(events, ruleConfig?, options?)` (`stimulus-simulator.ts:224`) implements counterfactual rule evaluation, but `trigger.ts:292` calls `simulateTriggerRule(events)` with `ruleConfig` omitted and exposes no `--rule` / `--bot-home` flag — replaying historical `decision` columns verbatim. | **HIGH (Train 4.2).** Add `--rule <json\|file>` and `--bot-home <dir>` flags to `rax trigger simulate` and wire `ruleConfig` into `simulateTriggerRule(events, ruleConfig)`. |
| **3. Blind Spot in `Trace` & `rax diagnose`** | **Train 4 facts (`StimulusEvaluated`, `WorkItem`, `DecisionGate`) emit zero `EventBus` / `TraceEvent` JSONL records** (`run-ledger-facts.ts:520` writes only to SQLite `runs.db`). `rax diagnose cause` and `dossier` (`#398`) cannot explain why a bot woke up, suppressed a trigger, or parked on a `DecisionGate`. | **HIGH (Train 4.2).** Emit typed `EventBus` + `TraceEvent` projections on `appendStimulusEvaluated`, `WorkItem` transitions, and `DecisionGate` transitions. |
| **4. Unwired Security Guard on Default-On Surface** | **`skillSynthesis` defaults to `true` (`execution-engine.ts:436`) and learned SQLite skills shadow filesystem skills on name collision (`skill-resolver.ts:179-184`), while P2 `SkillGuard` (`#414`) sits unwired.** | **CRITICAL SAFETY GAP (Train 5).** Wire `SkillGuard` at write (`ProceduralMemoryService.store` / `evolve`, `SkillSynthesizerService`) and retrieve (`SkillResolverService`, `activate-skill`), prevent learned skills from silently shadowing higher-trust workspace/installed skills without provenance match, and add `SkillGuardFired` trace/diagnose attribution. |
| **5. Off-Ledger LLM Token Spend** | **`memory-flush.ts:105` calls `llm.complete` off-ledger** (`#406` P3 report): tokens spent in moderate/aggressive episodic flush never increment `tokensUsed` or `cost` on `AgentResult.metadata` or `RunReceipt`. | **HIGH TRUTH GAP (Train 5).** Route `memory-flush.ts` (and `debrief` / `judgment` calls) through `RunScope` `LLMRequestCompleted` accounting (Invariant T4). |
| **6. Two Overlapping Tool-Policy Layers** | `packages/reasoning` enforces `evaluateToolPolicy` + `RunEnvelope.rails.maxCallsPerTool` (`tool-call-budget.ts`) inside `tool-observe.ts`, while `packages/tools` now enforces `ToolPolicyGate` (`tool-policy-gate.ts`, `#417`) inside `ToolService.execute`. | **MEDIUM (Train 5 / 6).** Keep `RunPosture` (`plan-only`, disclosure filtering) in `packages/reasoning` for **schema projection**, and consolidate runtime allow/deny/call-cap/cost-cap/approval enforcement into `ToolPolicyGate` so `code-action`, `reactKernel`, and MCP tools share one syscall gate. |
| **7. H3 Benchmark Overfitting Risk** | **Fixed deterministic LCG seeds (`seed = 42` in `h3/fixtures.ts:48-57`, `seed = 1337`)** are reused across every H3 evaluation (`#406` Q6), creating benchmark overfitting risk across 93 ledger iterations, and external multi-turn tool reliability (`τ-bench` / `#316` expanded tier matrix) is not yet automated. | **MEDIUM-HIGH (Train 5).** Add held-out seed rotation (`--seed-set heldout`) to H3 `verdict.ts` and add a lightweight `τ-bench`-style multi-turn policy-compliance external sanity slice alongside H3. |
| **8. Modality-Neutral Core Debt (`09` §2)** | Kernel messages (`LLMMessage.content`), `RunLedger` artifact references, and `Coding` evidence (`git diff` / test-run typed artifacts) are still predominantly `string`-typed (`Plan 9` Phases 2 & 4 unstarted). Without typed `file/diff/test-run` ledger artifacts and `RunAssessment`, coding-agent verification and Arc 3 supervisor perception remain string-heuristic. | **MEDIUM (Train 7).** Ship typed ledger artifact references (`file`, `diff`, `test-run`, `media`) + latency/interruption controller rails alongside Tier Profiles. |

---

## 6. Proposed Re-Sequenced Roadmap (Next 5 Release Trains)

**Governing Principle:** Close unwired split-truths and safety gates *before* adding new surface area; eliminate `Strategy->Policy` plumbing (Phase 7A) and land Tier Profiles (Steps 4–5) *before* multiplying runs across multi-agent teams (Arc 3). `WIP = 1` per domain warden lane.

| Train | Name & Strands | Exact Scope | Dependencies | Owning Wardens | Milestone / Lift / Safety Gate | Explicit Non-Goals |
|---|---|---|---|---|---|---|
| **Train 4.2** *(Immediate)* | **Persistent Bot & Gateway Last-Mile Convergence** *(K + P + T)* | 1. Wire `packages/gateway` & `gateway-runner.ts` through `StimulusEnvelope -> StimulusPipeline -> preWake -> WakeupBoundary -> WorkItem` on `runs.db`.<br>2. Expose agent-callable `await_signal` (`WaitService`), `decision_gate`, `work_item_update`, and 1-hop `bot_send` meta-tools under `.withBotHome()`.<br>3. Add `rax bot init/start/status` + `--rule` / `--bot-home` candidate-rule flags to `rax trigger simulate` (`trigger.ts:292`).<br>4. Project `StimulusEvaluated`, `WorkItem`, and `DecisionGate` to `EventBus` + `TraceEvent` + `rax diagnose`. | `#420`–`#425` (landed) | `gateway-warden`, `runtime-warden`, `cli-warden`, `harness-warden` | • E2E test: webhook/cron event → suppressed tick costs **0 LLM tokens** (Invariant T2) and writes `StimulusEvaluated` to `runs.db` + trace.<br>• Passed tick creates `WorkItem`, renders live in Cortex Inbox, parks on `WaitService` / `DecisionGate`, resumes across process restart.<br>• `rax trigger simulate --rule candidate.json` reports counterfactual suppression/fire delta at 0 tokens. | No multi-hop bot meshes (`MAX_BOT_SEND_HOPS = 1` stays); no new messaging channel adapters. |
| **Train 5** | **Safety, Cost Truth & Arc 2 Closure** *(P + T)* | 1. Wire P2 `SkillGuard` (`#414`) on skill write + retrieve + collision precedence (`skill-resolver.ts:179`), emit `SkillGuardFired` to trace/`rax diagnose`.<br>2. Close Arc 2 milestone gate: `AuditLogger` grant/deny persistence in `ToolPolicyGate`, egress flags in `PolicyOptions`, `08` §5.2b config truthfulness, `GuardrailService.checkOutput` default-on ablation + custom detector API.<br>3. Fix P3 off-ledger `memory-flush.ts:105` token accounting (Invariant T4) and run matched-arm `LearningGate` (`#403`) on `memory-flush` + P5 Haiku `RecallService` retest (`$5` cap → delete `iterate-recall-seam.ts` if `0.0pp`).<br>4. Add held-out seed rotation to H3 + report `BTpS` (Invariant T1). | Train 4.2, `#403`, `#414`, `#417`, `#419` | `memory-warden`, `tools-warden`, `runtime-warden`, `ablation-warden`, `harness-warden` | • `SkillGuard` clears **§2 Safety-Guard Rule** (`≥95%` catch, `≤5%` false-block, `0` tokens, `Δacc ≥ 0.0pp`).<br>• Arc 2 `08` §5 milestone matrix 100% green.<br>• `check-cost-accounting.sh` verifies `0` off-ledger `llm.complete` calls.<br>• `6.7` recall seam either clears §2 Lift Rule on frontier or is deleted outright. | No new skill-learning writers (P2 guards existing writers first). |
| **Train 6** | **Phase 7A: `Strategy->Policy` Plumbing Elimination** *(K + T)* *(Moved ahead of Arc 3)* | Execute Slices **7A.1 → 7A.4** (§3.4):<br>1. Complete `RunEnvelope`, retire 8 `*Input` interfaces, collapse `direct.ts` to 25-LOC preset.<br>2. Unify `plan-execute` + `blueprint` DAG wave executor (fixing `blueprint/worker.ts:365` `healedArgs` & `:209` detach degrade).<br>3. Extract one outer-loop RI observer + `RunScope` `Arbitrator` budget + ledger-backed `completed-actions.ts`.<br>4. Reconcile 4 strategy routers into `compileHarnessPlan`; route `code-action` Worker tools through `ToolPolicyGate`/`executeToolAndObserve` + Node `stripTypeScriptTypes`. | Steps 1–3 (`DONE`), `StrategyRun` (`DONE`), Train 5 | `reasoning-warden`, `tools-warden`, `ablation-warden` | • Net reduction of **`≥2,800` bespoke LOC** in `packages/reasoning/src/strategies/`.<br>• New regression tests green for `blueprint` `healedArgs`, `blueprint` detach approval, `code-action` approval + Node 22 TS strip, and `tree-of-thought` RI events.<br>• H3 check: **0 accuracy regression, ≤0% billed-token overhead** (`BTpS` flat or lower). | **No Phase 7B learned bandit/flywheel changes**; no changes to public strategy names (`reactive`, `plan-execute-reflect`, `blueprint`, `code-action`, etc. remain valid policy presets). |
| **Train 7** | **Steps 4 & 5 + C5 Perception: Tier Profiles, Context Economy & `RunAssessment`** *(K + P + T)* | 1. **Step 4 Tier Profiles:** Wire `HarnessPlan` (`budget`, `toolSurface`, `memoryPosture`) into named explicit per-tier profiles (`local-compact`, `mid-balanced`, `frontier-cached`, `coding-verified`), making tool pruning and disclosure explicit profile knobs (§5.1) with `100%` mid-pass prefix hash stability (Invariant T3).<br>2. **Modality-Neutral Core slice (`Plan 9` P2/P4):** Typed `RunLedger` artifact refs (`file`, `diff`, `test-run`, `media`) + controller latency/interruption rails.<br>3. **C5 `RunAssessment`:** Continuous deterministic progress/stall/confidence projection from `RunLedger` + `RunContract` — unlocking Arc 3. | Train 6 (`HarnessPlan` unified) | `reasoning-warden`, `core-warden`, `runtime-warden`, `ablation-warden` | • Each default-on tier profile clears §2 Lift Rule or no-regression cost reduction (`BTpS`) on its target tier (Rung 2 + Rung 3).<br>• Prefix hash stability = `100%` across multi-turn cached runs (Invariant T3).<br>• `RunAssessment` deterministically classifies progress vs stall on replay corpus at `0` LLM tokens (satisfies **C5**). | No multi-agent supervisor topologies yet; no speculative RLM recursive sub-call default. |
| **Train 8** | **Arc 3 (Governed Teams & A2A v1.0 `#368`) + §6.10 Thin-Sugar AST** *(P + K + T)* | 1. **Arc 3 Teams (post-C5):** A2A v1.0 wire alignment (`#368`), child runs spawned with narrowed `ToolPolicyGate` + `BotHome` grants (never wholesale inherited), parent supervision driven by child `RunAssessment` + `RunReceipt`.<br>2. **§6.10 Thin-Sugar Config AST (§5.1):** Compile 89 fluent withers into canonical `AgentConfig` (`+ BotHomeManifest`), derive `createLightRuntime` from `compileAgentRuntimeLayer`, bridge Open Agent Spec `26.1.2`, and close remaining 19 `#213` wither behavioral proofs. | Train 7 (**C5 `RunAssessment` satisfied**) | `a2a-warden`, `runtime-warden`, `compose-warden`, `harness-warden` | • Sub-agent permission-narrowing + A2A `tasks/cancel` + parent budget rollup green.<br>• Multi-agent topology opt-in unless it clears §2 Lift Rule (`BTpS` included) over single-agent `plan-execute`/`blueprint`.<br>• Config representations reduced from **9 → 3** (`Fluent Builder Sugar` → `AgentConfig AST` ↔ `Open Agent Spec / BotHome files`); `#213` `UNOBSERVABLE-DETERMINISTIC` SILENT count = `0`. | No unconstrained multi-hop autonomous swarms; no breaking removals of existing `.withX()` builder methods. |

*(Arc 4 + **Phase 7B** — validated skill distillation and learned policy compilation — follows Train 8 once P1 `LearningGate` and P2 `SkillGuard` have live operational history.)*

---

## 7. Exact Proposed Amendments to `09-UNIFIED-PROGRAM.md`

Upon owner review and ratification, apply the following **11 surgical amendments** to `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md` (line numbers reference `09-UNIFIED-PROGRAM.md` on `origin/dev` at `d6537dcbc`):

### Amendment 1 — Header Ratification Stamp (`lines 13–18`)

Append below the `2026-12-16` amendment block:

```markdown
**Amended 2026-12-19** (ratification event; owner approval): §1 Strand P updated to name
Governed Persistent Bots & Reactive Stimulus beside the four OS arcs; §2 extended with
the Safety-Guard Rule (item 46), Learning-Evidence Rule (P1, #403), and four token/cost
invariants; §3 C1/C6/C7 annotated (`WorkItem`/`DecisionGate`/`StimulusEvaluated` on C1;
Phase 7 split into 7A plumbing ahead of Arc 3 vs 7B learned flywheel in Arc 4; C7 closed
by #407); §4 refreshed to `v0.22.0` + 53 `dev` commits (correcting wither and strategy
LOC counts); §6.2 and §6.3 marked RESOLVED, §6.7 and §6.10 updated; §7.1 and §8
re-sequenced for Trains 4.2 → 8. Proposal & audit evidence:
[[../Design-Specs/2026-12-19-unified-program-v2-proposal]].
```

### Amendment 2 — §1 Strand P Table Row (`lines 36–41`)

Replace the **P — Product** row in §1's table with:

```markdown
| **P — Product** | OS arcs & persistent runtime: Log+Process+Receipt ✅ → Syscall Boundary+Policy Gate → Zero-Token Stimulus & Persistent Bot (`BotHome` + Cortex Workbench) → Team (post-C5) → Validated Flywheel (08 v6.0) | around & between runs |
```

### Amendment 3 — §2 Program Invariants: Safety-Guard Rule, Learning-Evidence Rule & Cost/Token Invariants (`insert after line 55`)

Insert after the **Lift Rule** bullet (`line 55`):

```markdown
- **The safety-guard rule (NEW 2026-12-19, item 46).** A defensive security or integrity
  guard (`SkillGuard`, `StimulusEnvelope`/`WakeupBoundary`, `ToolPolicyGate`, output/egress
  screens) is judged by protection + zero-harm, not task-accuracy lift. Default-on
  requires ALL FOUR legs: (1) **no accuracy regression** on benign H3 tasks, (2) **zero
  LLM token overhead** (`0` extra model calls, p95 check latency `≤5 ms`), (3) **`≥95%`
  catch rate** on a committed adversarial corpus covering its named threat classes, and
  (4) **`≤5%` false-block rate** on a committed benign corpus. Every fire/quarantine must
  emit a typed ledger/trace fact readable by `rax diagnose`.
- **The learning-evidence rule (NEW 2026-12-19, P1 / PR #403).** Any cross-run memory,
  calibration, skill-synthesis, or policy-learning mechanism must report three separate
  numbers against a matched `learningOff` arm (`packages/benchmarks/src/gate/learning.ts`):
  `cold`, `warmSameTask`, and `transfer`. Promotion requires `transfer` passing the lift
  rule (including amortized write/flush tokens) and `cold` regressing by `≤2pp`.
  Incomplete splits withhold baseline pinning.
- **Four token and cost efficiency invariants (NEW 2026-12-19):**
  1. *Billed Tokens per Solved Task (`BTpS`)* (`totalBilledTokens / solvedTasks`) is
     reported beside mean billed tokens on every bench verdict.
  2. *Zero-token idle discipline:* a persistent bot (`Gateway` / `BotHome`) with no
     stimulus passing deterministic `StimulusPipeline` + `preWake` spends **0 LLM calls
     and 0 billed tokens**; polling LLM heartbeat wakes are forbidden.
  3. *Prefix-cache stability:* within a pass (`≥3` iterations), system + tool-schema
     prefix hashes remain `100%` stable unless an explicit tool-disclosure transition fires.
  4. *Zero off-ledger LLM calls:* every `llm.complete`/`llm.stream` call in `bootstrap`,
     `kernel`, `finalize`, `memory-flush`, `debrief`, or `judgment` must emit
     `LLMRequestCompleted` into `RunScope` cost accounting.
```

### Amendment 4 — §3 Convergence Rulings C1, C6, C7 Annotations (`lines 75–112`)

Update **C1**, **C6**, and **C7** in §3:

```markdown
- **C1 — One event store.** RunLedger (`runs.db`) is the substrate — holding both
  within-run reasoning/tool facts and between-run persistent bot facts (`WorkItem`,
  `DecisionGate`, `StimulusEvaluated`, PR #421). Trace JSONL, EventBus, `run_events`,
  Cortex Bot Inbox (#424), and `steps[]` are projections. No second store. Raw LLM I/O
  stays a linked replay record, deliberately **not** ledger data.
- **C6 — The flywheel is the policy compiler grown up, split into two gated phases.**
  **Phase 7A** (structural `Strategy->Policy` plumbing elimination: collapsing bespoke
  strategy input/DAG/RI/sandbox plumbing onto `RunEnvelope`, `StrategyRun`, and
  `ToolPolicyGate` with zero new heuristics) runs **ahead of Arc 3** now that Steps 1–3
  are closed. **Phase 7B** (learned policy compilation + Arc 4 skill/policy flywheel)
  stays in Arc 4, gated by the §2 Learning-Evidence Rule (#403) and Safety-Guard Rule (#414).
- **C7 — One terminal truth.** **NEW 2026-08-12; SATISFIED 2026-12-18 (PR #407).** `run()`,
  `runStream()`, durable rows, receipts, trace completion and UI state project one
  reconciled `TerminalOutcome` (`engine/finalize/derive-outcome.ts:96`,
  `terminal-outcome-read.ts:214`) and `RunLedger` `tool-invocation` entries.
```

### Amendment 5 — §4 Verified State Table & §4.2 Post-`v0.22.0` Table (`lines 114–219`)

Replace the `2026-12-16` §4 table with the verified `2026-12-19` (`d6537dcbc`) table from **Section 2** of this proposal (preserving the `2026-12-16` kernel-overhead comparator ruling verbatim and archiving the `2026-12-16` snapshot note alongside §4.1), and append **Section 2.1** (`Post-v0.22.0 Delivery Record`) as `§4.3 Landed on dev since v0.22.0 (recorded 2026-12-19)`.

### Amendment 6 — §6.2 & §6.3 Marked RESOLVED, §6.4 Stale-Comment Note Closed (`lines 296–351`)

- In **§6.2 (`lines 296–308`)**, replace `STILL OPEN, narrowed` with:
  `**RESOLVED 2026-12-18 (PR #407, Step 2 S3; verified 2026-12-19).** deriveTaskOutcome (engine/finalize/derive-outcome.ts:96) projects readReconciledOutcome (terminal-outcome-read.ts:214) and RunLedger tool-invocation entries (:309-325); builder/helpers.ts reasoningSteps deliverable/tool reconstruction is deleted.`
- In **§6.3 (`lines 310–337`)**, replace `STILL OPEN, narrowed` with:
  `**RESOLVED 2026-12-18 (PRs #386, #397, #401, Step 2 S1–S2; verified 2026-12-19).** execute-stream.ts owns its producer in stream scope (0 forkDaemon calls; stream-consumer-close-stops-producer.test.ts), A2AHttpServer interrupts task fibers on tasks/cancel via scoped FiberMap (#397), and BackgroundWork joins memory-flush and learning fibers on dispose() (#386). Residual non-critical daemons (adaptive.ts:703 shadow query, run-cost.ts:156, human-gate.ts:473) remain tracked hygiene items.`
- In **§6.4 (`lines 350–351`)**, replace `Stale comment to fix: tool-observe.ts:642...` with `Stale comment at tool-observe.ts:642 fixed in PR #385 (c58243d44).`

### Amendment 7 — §6.7 Updated Live File Citation (`lines 368–375`)

Update `iterate-pass.ts:630-671` in **§6.7** to:
`packages/reasoning/src/kernel/loop/turn-operations.ts:308-328 (calling runPerIterRecall in iterate-recall-seam.ts:15-45)` and note that P5 (frontier Haiku retest, `$5` cap) decides final deletion of the seam.

### Amendment 8 — §6.10 Verified 9 Config Representations & Separate `createLightRuntime` (`lines 393–406`)

Replace the `UNVERIFIED` sentence at the end of **§6.10** with:

```markdown
**Re-verified 2026-12-19:** `createRuntime` (`packages/runtime/src/runtime.ts:255`) and
`createLightRuntime` (`packages/runtime/src/runtime.ts:901`) still assemble separate top-level
layer graphs (`RuntimeOptions` vs `LightRuntimeOptions` at `runtime-types.ts:964`), and the
representation count is now **nine** with Open Agent Spec `26.1.2` (`agent-spec.ts:53`) and
`BotHomeManifestSchema` (`bot-home-policy.ts:200`, #420). Live public wither count is **89**
(`WITHER_CEILING = 89`, `builder-wither-ratchet.test.ts:56`). Cure (Train 8): freeze the 89
ceiling, compile fluent withers as 1-line thin sugar over canonical `AgentConfig` (+ optional
`botHome` slice), derive `createLightRuntime` as a `"light"` profile of one layer compiler,
and bridge Open Agent Spec `26.1.2` + `BotHome` directories at the file boundary — never a
big-bang breaking builder rewrite.
```

### Amendment 9 — §7 Status Paragraph Updated (`lines 490–517`)

Update **Status of the path** (`lines 490–517`) to record:
- Steps 1, 2, and 3 **CLOSED** (`6.1`–`6.6`, `6.8`, `6.9`, `6.11` all `RESOLVED`); only `6.7` (recall seam deletion pending P5) and `6.10` (9 config representations) remain open.
- Arc 2 syscall boundary landed (`ToolPolicyGate` `#417` + `.withPolicy()` `#419`), leaving 4 explicit closure items for Train 5 (`AuditLogger` grant/deny persistence, egress flags in `PolicyOptions`, `08` §5.2b config truthfulness, `GuardrailService.checkOutput` default-on ablation + custom detector API).
- Train 4 engine primitives (`#420`–`#425`) and Cortex 3-Pane Workbench landed on `dev`, with Gateway/CLI/Trace last-mile wiring scheduled immediately as **Train 4.2**.

### Amendment 10 — §7.1 Re-Ranked Next Work (`lines 519–538`)

Replace items 3–5 of **§7.1** (keeping items 1–2 `DONE 2026-12-17` as historical record) with the **5-Train sequence** from **Section 6** of this proposal:
- **3. Train 4.2 — Persistent Bot & Gateway Last-Mile Convergence** (wire `Gateway` → `StimulusPipeline` → `WakeupBoundary` → `WorkItem`; wire `ruleConfig` in `rax trigger simulate`; project bot facts to `TraceEvent`/`rax diagnose`; expose `WaitService`/`DecisionGate`/`bot:send` tools & `rax bot` CLI).
- **4. Train 5 — Safety, Cost Truth & Arc 2 Closure** (wire P2 `SkillGuard` `#414` + skill-collision precedence; close Arc 2 milestone gate; fix P3 `memory-flush.ts:105` off-ledger LLM call; run P3/P5 gates and delete `6.7` recall seam if `0.0pp`; add H3 held-out seed rotation + `BTpS`).
- **5. Train 6 — Phase 7A `Strategy->Policy` Plumbing Elimination** (Slices 7A.1–7A.4 ahead of Arc 3: complete `RunEnvelope`, unify `plan-execute`/`blueprint` DAG wave executor, unify outer-loop RI observer + `RunScope` budget, collapse 4 strategy selectors into `compileHarnessPlan`, route `code-action` Worker tools through `ToolPolicyGate`/`executeToolAndObserve`).
- **6. Train 7 — Steps 4–5 Tier Profiles, Context Economy, Modality-Neutral Artifacts & C5 `RunAssessment`** (unlocks Arc 3).
- **7. Train 8 — Arc 3 Governed Teams & A2A v1.0 (`#368`) + §6.10 Thin-Sugar Config AST** (followed by Arc 4 + Phase 7B learned flywheel behind P1 `#403` + P2 `#414`).

### Amendment 11 — §8 "What Is NOT the Path" Strategy Clause Updated (`lines 547–550`)

Replace the outdated `Strategy merging as near-term work` bullet (`lines 547–550`) — whose precondition ("Steps 2–3 remove structurally") is now discharged — with:

```markdown
- **Learned strategy/policy bandits (Phase 7B) before plumbing convergence (Phase 7A) and
  P1/P2 gates.** Steps 1–3 and `StrategyRun` (`strategy-run.ts`) are now closed, so
  eliminating the remaining `4,400 LOC` of duplicate strategy plumbing (Phase 7A, Train 6)
  IS authorized ahead of Arc 3 — without deleting public strategy preset names. What stays
  forbidden until Arc 4 is **Phase 7B** (learned routing/synthesis flywheels modifying
  defaults without clearing the §2 Learning-Evidence Rule #403 and Safety-Guard Rule #414)
  and **polling LLM heartbeat loops** (violating §2 Zero-Token Idle Discipline).
```
