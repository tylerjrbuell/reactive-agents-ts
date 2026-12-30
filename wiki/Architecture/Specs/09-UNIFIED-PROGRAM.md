# 09 — The Unified Program (Canonical North Star)

**Terms:** [[../Design-Specs/2026-12-01-reactive-agents-ontology|the Reactive Agents ontology]] (ratified 2026-12-01) is the single source for harness, kernel, strategy, gates and units of work; "Strand K — Kernel" below names the harness overhaul programme, and "kernel" elsewhere means the one reasoning loop.

**Amended 2026-12-30** (ratification event; owner ratification of One Log / `G8` Steps 1–4): §3 C1 rewritten as "One event store" over append-only `session_entries` + derived `session_heads`.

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

**Amended 2026-12-19** (ratification event; owner approval): §1 Strand P updated to name
Governed Persistent Bots & Reactive Stimulus beside the four OS arcs; §2 extended with
the Safety-Guard Rule (item 46), Learning-Evidence Rule (P1, #403), and four token/cost
invariants; §3 C1/C6/C7 annotated (`WorkItem`/`DecisionGate`/`StimulusEvaluated` on C1;
Phase 7 split into 7A plumbing ahead of Arc 3 vs 7B learned flywheel in Arc 4; C7 closed
by #407); §4 refreshed to `v0.22.0` + 53 `dev` commits (correcting wither and strategy
LOC counts); §6.2 and §6.3 marked RESOLVED, §6.7 and §6.10 updated; §7.1 and §8
re-sequenced for Trains 4.2 → 8. Proposal & audit evidence:
[[../Design-Specs/2026-12-19-unified-program-v2-proposal]].

**Amended 2026-12-21** (ratification event; owner approval, item 190): §4 refreshed to
`origin/dev` (`de56a7b01`, 148 commits post-`v0.22.0`; audited at `05d5539b9`); §4.3
updated recording Trains 4.2–8 landed on `dev`; §7.1 re-ranked to **Differentiator
Hardening & Cortex Convergence (Waves 1–3)** ahead of `v0.23.0` release cut and Arc 4
flywheel. Decision doc:
[[../../Decisions/2026-12-21-differentiators-polish-and-trains-4-8-closure]].

**Amended 2026-12-22** (ratification event; owner approval, Item 262 / e2539, full
Convergence Waves 0–4 F1a + F2–F10): §2 Lift Rule extended with statistical-power
design rules (F6: paired-replay on matched seeds, non-inferiority leg for
removals/simplifications, Wave 0.4 power sizing); §7.1 re-ranked placing **Convergence
Waves 0–3** ahead of Arc 4 Validated Flywheel, with Wave 4 lift-gated ablations
following (F10). Ontology updated with F7 ratified terms.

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
| **P — Product** | OS arcs & persistent runtime: Log+Process+Receipt ✅ → Syscall Boundary+Policy Gate → Zero-Token Stimulus & Persistent Bot (`BotHome` + Cortex Workbench) → Team (post-C5) → Validated Flywheel (08 v6.0) | around & between runs |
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
  **Statistical-power amendment (NEW 2026-12-22, owner-ratified F6, Item 262):** the
  `≥3pp` accuracy lift and `≤15%` billed-token overhead thresholds for new default-on
  promotions remain unchanged; in addition: (i) **paired-replay on matched seeds** is the
  default ablation design to minimize variance across arms, (ii) **removals and
  simplifications** are evaluated on a **non-inferiority leg** (confirming no meaningful
  accuracy regression while reducing complexity or billed tokens) rather than requiring
  `+3pp` accuracy lift, and (iii) **sample-size power sizing** follows the Wave 0.4
  power analysis so underpowered cells are sized up front rather than discarded post hoc.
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

- **C1 — One event store (AMENDED 2026-12-30, owner ratification — One Log / `G8`).**
  `session_entries` (append-only SQLite table inside `runs.db` / Cortex's single DB) is the
  one durable log for conversation and execution history — holding turns, tool calls, tool
  results, compaction boundaries, snapshots, read markers, and persistent bot facts
  (`WorkItem`, `DecisionGate`, `StimulusEvaluated`).
  - **What changes:** Cortex's second conversation table (`cortex_chat_turns`), its sync
    bridges (`resyncFromTurns`, `ensureSeededFromTurns`), and the 4-namespace subagent ID
    alias layer (`recordSubAgentAlias` / `resolveCanonicalSubId` / `findWorkerForSubAgent`)
    are retired. Fast sidebar/inbox queries read a derived, rebuildable `session_heads`
    projection table (`<= 20 ms` p95; Stage 0 V2 measured `2.16 ms` p95 at 200K entries).
    `RunLedger` becomes a computed view over the same log rather than a separate mutable
    store. SQLite `BEFORE UPDATE` / `BEFORE DELETE` triggers enforce append-only immutability
    on `session_entries` (rewind and summary edits append new branch/boundary entries; they
    never rewrite or delete rows).
  - **What stays protected:** Raw LLM I/O stays a linked replay record, **not** log data.
    Session-level configuration (`cortex_chat_sessions` name, agent config, mode, todo list)
    stays a lightweight metadata row, never a second transcript store. `Trace JSONL`,
    `EventBus`, `run_events`, Cortex Bot Inbox, and `steps[]` remain projections.
  - **What stays reversible:** Migration runs in 4 gated steps (triggers + `session_heads` →
    dual-write parity gate → flag-guarded read cutover with automatic DB backup → retirement)
    so any step can roll back in one env flag without data loss.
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

## 4. Verified state (refreshed 2026-12-19)

Every row below was verified directly against `origin/dev` (`d6537dcbc8fafa7daf646b8f5fbb86bba09abf11`)
on `2026-12-19`. Two measurement errors in the `2026-12-16` §4 table are explicitly
corrected per the Honest-Claims Law. The 2026-08-12 table (and 2026-12-16 snapshot note)
follow as dated history (§4.1); its rows are superseded where a row below says so, and
read as of their stated dates otherwise.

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

*(Snapshot note — 2026-12-16: `v0.21.0` live on npm, 50 commits / 30 PRs unreleased on
`dev`, 14 pending changesets, ledger 93 entries / 87 since 2026-08-13, slim install #338,
reliability matrix #350/#360, `db01740e7`. Two 2026-12-16 counts were corrected in the
2026-12-19 table above: public builder withers were **88**, not 91; `strategies/` LOC
counted only 11 top-level files at `5,635`, missing 51 subdirectory files totaling `8,006`.)*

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

### 4.3 Landed on `dev` since `v0.22.0` (recorded 2026-12-19)

| Strand | Shipped on `dev` Since `v0.22.0` (2026-12-17 → 2026-12-19) | Commits / PRs |
|---|---|---|
| **K — Kernel & Convergence** | **Step 2 closed end-to-end (C7, `6.2`, `6.3`):** A2A `tasks/cancel` interrupts active run via scoped `FiberMap` + `AbortSignal` (`#397` `#383`, S1); `execute-stream.ts` producer moved from `forkDaemon` to stream-owned scope (`#401`, S2); `deriveTaskOutcome` projects reconciled `TerminalOutcome` + `RunLedger` `tool-invocation` entries, deleting `builder/helpers.ts` `reasoningSteps` reconstruction (`#407`, S3). `BackgroundWork` registry joins detached memory-flush and learning fibers on `dispose()` (`#386` `#382`). Root-cause fixes for empty-arg recovery, listed-entity false positives, orphaned traces (`#412`), input-prefetch path/hyphen exclusions (`#380`, `#396`), Ollama malformed tool-arg JSON recovery (`#411`), and pulse loop detection on kernel action steps (`#405`). Bedrock + `.withModel({ cacheSystemPrompt })` explicit prompt-cache breakpoints (`#377`, `#393`). | `#377`, `#380`, `#385`, `#386`, `#391`, `#393`, `#396`, `#397`, `#401`, `#405`, `#407`, `#411`, `#412` |
| **P — Product (Arc 2 + Train 4 + Cortex)** | **Arc 2 slices 2–3:** fail-closed `ToolPolicyGate` in `ToolService.execute` (`#417`) and `.withPolicy()` wiring `ToolPolicyGate`, `IdentityService`, `CostService`, and `BotLifecycleHooks.runOnEscalate` (`#419`).<br>**Train 4 slices 1–5 + 4.1:** `BotHome` manifest & compiler (`#420`), `WorkItem`/`DecisionGate`/`StimulusEvaluated` facts on `runs.db` (`#421`), `StimulusEnvelope` + `StimulusPipeline` + `WaitService` (`#422`), `BotLifecycleHooks` + 1-hop `BotSendService` + `WakeupBoundary` (`#423`), Cortex Bot Inbox projection (`#424`), `simulateTriggerRule` + `rax trigger simulate` (`#425`).<br>**Cortex 3-Pane Workbench:** app-wide 3-pane shell, collapsible `ActivityRail`, Chat left-rail Inbox & Bots group, inline `DecisionGate` approve/deny/answer, queued steering card + inline compaction (`#408`, `#413`), honest context popover + ledger policy/budget card, `ChatPanel` decomposed `<800 LOC`. | `#408`, `#413`, `#416`, `#417`, `#419`, `#420`, `#421`, `#422`, `#423`, `#424`, `#425`, `50e9a0397`..`306494b96` |
| **T — Truth, Safety & Tooling** | **P1 learning-evidence split** (`#403`). **P2 skill write/retrieve guard spike** (`#414`, unwired). **P3 memory-flush token accounting & Q3–Q6 repo audit** (`#406`). `rax diagnose dossier` ranking harness-attributable failures (`#398`). `context.harnessTail` trace recording (`#381`). Provider-agnostic warden persistent memory (`#364`, `#415`). Explicit CI build + docs prerender job (`#402` `#374`), recaptured golden traces (`#388`, `#400`), refreshed model price snapshot (`#395`), Effect floor `^3.15.0` (`#389`). | `#364`, `#373`, `#381`, `#384`, `#388`, `#389`, `#390`, `#392`, `#395`, `#398`, `#399`, `#400`, `#402`, `#403`, `#404`, `#406`, `#409`, `#410`, `#414`, `#415` |

#### Trains 4.2–8: landed on `dev` post-v0.22.0 (recorded 2026-12-21)

- **Train 4.2 (Persistent Bot & Cortex Workbench):** `BotHome` compiler, `WorkItem`/`DecisionGate`/`StimulusPipeline`/`WaitService`/`WakeupBoundary`/`BotLifecycleHooks`/`BotSendService` (`#420`–`#425`), `Gateway`→`StimulusPipeline` (`#429`), `rax bot`/`trigger simulate` (`#430`, `#434`), Cortex 3-Pane Bot Home Chat, Connector Gallery, Multi-Trigger Engine (`05d5539b9`), Dynamic Subagent Workers (Item 179), Orchestrator/Team tab (`#470`).
- **Train 5 (Safety, Cost Truth & Arc 2):** `ToolPolicyGate` in `ToolService.execute` + `.withPolicy()` (`#417`, `#419`, `#438`), `SkillGuard` (`#414`, `#441`), `CustomDetector` & `checkOutput` ablation (`#459`), memory-flush cost tracking (`#442`), H3 seed rotation + `BTpS` (`#447`).
- **Train 6 (Phase 7A Plumbing Convergence):** `RunEnvelope` + `direct.ts` collapse (`#439`), `plan-execute`/`blueprint` unification (`#443`), RI observer + `RunScope` budget (`#446`), `compileHarnessPlan` + `code-action` via `executeToolAndObserve` (`#448`), Bedrock + `cacheSystemPrompt` (`#377`, `#393`, `#453`).
- **Trains 7–8 (C5, Arc 3 Foundations & A2A v1.0):** Canonical Tier Profiles (`#450`), `Artifact` + C5 `RunAssessment` (`#454`), canonical `AgentConfig` compiler (`#456`), C5-safe governed delegation & `executeGovernedDelegationPlan` (`#457`, `#463`, `#473`), A2A v1.0 alignment (`#368`, `#474`), 30-task BFCL v4 local receipt (`#458`).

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
**RESOLVED 2026-12-18 (PR #407, Step 2 S3; verified 2026-12-19).** `deriveTaskOutcome`
(`engine/finalize/derive-outcome.ts:96`) projects `readReconciledOutcome`
(`terminal-outcome-read.ts:214`) and `RunLedger` `tool-invocation` entries (`:309-325`);
`builder/helpers.ts` `reasoningSteps` deliverable/tool reconstruction is deleted.

**6.3 Stream execution detached from its caller.** `execute-stream.ts:811-814` uses
`Effect.forkDaemon` for correctness-critical work; `run-controller.ts:247-251` aborts only
its own controller. Cancelling a stream does not stop the run — measured: a second run
overlapped the first while its model request was still completing.
**RESOLVED 2026-12-18 (PRs #386, #397, #401, Step 2 S1–S2; verified 2026-12-19).**
`execute-stream.ts` owns its producer in stream scope (`0` `forkDaemon` calls;
`stream-consumer-close-stops-producer.test.ts`), `A2AHttpServer` interrupts task fibers on
`tasks/cancel` via scoped `FiberMap` (`#397`), and `BackgroundWork` joins memory-flush
and learning fibers on `dispose()` (`#386`). Residual non-critical daemons
(`adaptive.ts:703` shadow query, `run-cost.ts:156`, `human-gate.ts:473`) remain tracked
hygiene items.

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
comment at `tool-observe.ts:642` fixed in PR #385 (`c58243d44`).

**6.5 Evidence semantics differ by caller. RESOLVED 2026-08-18** — callers derive coveredTools from ledger-backed deriveRequirementEvidence (terminal-gate.ts header, divergence (b)); verified 2026-09-14. `terminal-gate.ts:26-35` documents it: the
kernel counts a required tool covered when **attempted**, plan-execute when **completed**.
`final-answer` is exempt from grounding and coverage entirely (`:241-246`).

**6.6 Two path-confinement authorities. RESOLVED** — path-resolver.ts no longer remaps out-of-root paths; file-operations.ts throw is the sole authority; verified 2026-09-14. `healing/path-resolver.ts:43-55` silently remaps
an out-of-root absolute path to a working-dir basename; `skills/file-operations.ts:371-386`
independently **throws** on traversal, against a different root (`getFileRoot()`). Symptom
F9: `file-write` and `file-read` both succeed, terminal verification checks the original
path, run fails after successful execution. *Fix = pick one authority, delete the other —
narrower than the "canonical argument identity everywhere" the 08-10 proposals asked for.*

**6.7 Work paid for and discarded.** `packages/reasoning/src/kernel/loop/turn-operations.ts:308-328`
(calling `runPerIterRecall` in `iterate-recall-seam.ts:15-45`) computes recall context and
skills, then `void`s both — the comment admits it. P5 (frontier Haiku retest, `$5` cap)
decides final deletion of the seam. The `goal_state` half is RESOLVED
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
private fields (`builder.ts:455`) remain. **Re-verified 2026-12-19:** `createRuntime` (`packages/runtime/src/runtime.ts:255`) and
`createLightRuntime` (`packages/runtime/src/runtime.ts:901`) still assemble separate top-level
layer graphs (`RuntimeOptions` vs `LightRuntimeOptions` at `runtime-types.ts:964`), and the
representation count is now **nine** with Open Agent Spec `26.1.2` (`agent-spec.ts:53`) and
`BotHomeManifestSchema` (`bot-home-policy.ts:200`, #420). Live public wither count is **89**
(`WITHER_CEILING = 89`, `builder-wither-ratchet.test.ts:56`). Cure (Train 8): freeze the 89
ceiling, compile fluent withers as 1-line thin sugar over canonical `AgentConfig` (+ optional
`botHome` slice), derive `createLightRuntime` as a `"light"` profile of one layer compiler,
and bridge Open Agent Spec `26.1.2` + `BotHome` directories at the file boundary — never a
big-bang breaking builder rewrite.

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

**Status of the path, re-verified 2026-12-19.** Steps 1, 2, and 3 above are **CLOSED**
(`6.1`–`6.6`, `6.8`, `6.9`, and `6.11` are all `RESOLVED`); only `6.7` (recall seam
deletion pending P5) and `6.10` (9 config representations) remain open. Arc 2's syscall
boundary landed (`ToolPolicyGate` `#417` + `.withPolicy()` `#419`), leaving four explicit
closure items for Train 5: `AuditLogger` grant/deny persistence in `ToolPolicyGate`, egress
flags promoted into `PolicyOptions`, `08` §5.2b config truthfulness, and
`GuardrailService.checkOutput` default-on ablation + custom detector API. Train 4 engine
primitives (`#420`–`#425`) and the Cortex 3-Pane Workbench landed on `dev`, with
Gateway/CLI/Trace last-mile wiring scheduled immediately as **Train 4.2**. Arc 3 stays
behind C5; its A2A v1 alignment half of #328 is deferred there (PR #367).

### 7.1 Re-ranked next work (amended 2026-12-22, F10)

Order, highest first. This replaces the 2026-12-21 ranking (Waves 1–3 differentiator
hardening now landed on `dev`) and places **Convergence Waves 0–3** ahead of Arc 4
Validated Flywheel, with Wave 4 lift-gated ablations following (owner-ratified
2026-12-22, Item 262 / e2539).

1. **DONE (on `dev`, unreleased) — Trains 4.2 through 8 foundations** (recorded in §4.3
   above; awaiting `v0.23.0` cut).
2. **DONE (on `dev`, unreleased) — Differentiator Hardening Waves 1–2 & External Cortex MCP (Items 185–190, 208, 210):**
   closed root bugs and Honest-Claims / C4 gaps in `cost` (`#478`), `observability` (`#479`),
   `memory` (`#480`, `#486`), `verification` (`#481`), `reactive-intelligence` (`#482`), and
   `eval` ↔ Cortex `/api/evals` C4 unification (`#484`); wired live governed delegation,
   Cortex full-potential surfacing, 2-entity Autonomics & Reflexes (`#494`), background
   processes (`#491`, `#496`), live steering (`#497`, `#502`), lazy MCP hydration (`#500`),
   visual QA polish (`#501`), and the opt-in External Cortex MCP Server (`#493`).
3. **ACTIVE (on `dev`) — Convergence Waves 0–3 (F1a + F2–F10, ~-2.5k net LOC):**
   - **Wave 0:** Harness instrumentation & truth baselines (Wave 0A) + truth fixes &
     owner-ratified governance/ontology amendments F6/F7/F10 (Wave 0B) + Wave 0.4
     sample-size power sizing.
   - **Wave 1:** Typed `ToolEffect` (`read | write | destructive | unknown`) boundary
     across built-in tools, `ToolPolicyGate`, and `ToolPosture`.
   - **Wave 2:** Single typed `CortexOp` registry projected uniformly to HTTP, External
     MCP, `rax cortex` CLI, and chat, backed by per-run posture-scoped
     `CORTEX_RUN_TOKEN` (`child ⊆ parent`).
   - **Wave 3:** Shell-native Cortex `Auto` mode under F1a + `builtins: "coding"`
     convergence (~-2.5k net LOC reduction across duplicated desk/tool plumbing).
4. **NEXT — Wave 4 (Lift-Gated Ablations) & `v0.23.0` Release Cut:**
   paired-replay ablations and non-inferiority checks under the amended §2 Lift Rule
   (F6), Cortex showcase docs/screenshots refresh (Item 188), and `v0.23.0` release cut.
5. **Post-Convergence — Arc 4 Validated Flywheel & Remaining Owner-Gated Proof:** Phase 7B
   learned policies/skills behind P1 (`#403`) + P2 (`#414`), `τ-bench` multi-turn receipt,
   Postgres `RunStore` (`#313`), and semver window decision (`#288`).

## 8. What is NOT the path

- **A new north-star document.** Three attempts; all absorbed here.
- **A parallel multi-wave migration program** started before Move 1 merges. WIP = 1.
- **`RunSupervisor` / `AgentSpec` as a greenfield seam.** The diagnosis behind them is
  correct and is recorded as §6; the cure is Steps 1–3 done incrementally, each with its own
  abort gate. Their published estimates ("20–40% lower latency", "15–35% fewer tokens") are
  the authors' own directional hypotheses and **must not be promoted to expectations.**
- **Learned strategy/policy bandits (Phase 7B) before plumbing convergence (Phase 7A) and
  P1/P2 gates.** Steps 1–3 and `StrategyRun` (`strategy-run.ts`) are now closed, so
  eliminating the remaining `4,400 LOC` of duplicate strategy plumbing (Phase 7A, Train 6)
  IS authorized ahead of Arc 3 — without deleting public strategy preset names. What stays
  forbidden until Arc 4 is **Phase 7B** (learned routing/synthesis flywheels modifying
  defaults without clearing the §2 Learning-Evidence Rule #403 and Safety-Guard Rule #414)
  and **polling LLM heartbeat loops** (violating §2 Zero-Token Idle Discipline).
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
