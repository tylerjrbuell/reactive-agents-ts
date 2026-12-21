---
type: decision
status: accepted
created: 2026-12-21
tags: [decision, unified-program, ratification, item-190, differentiators, cortex, v0-23-0]
---

# Differentiators polish and Trains 4.2–8 closure (amendment to 09)

**Decided by the owner, 2026-12-21 (item 190, event e1910: "Approve canonical doc refresh and start Wave 1").** Ratification event for an amendment to [[../Architecture/Specs/09-UNIFIED-PROGRAM|09]] §4, §4.3, and §7.1. Per 09 §9, a change to 09 needs a decision doc.

## Context

- Between `v0.22.0` (`70e192616`, 2026-12-17) and `origin/dev` (`de56a7b01`, 148 commits ahead of `v0.22.0`, 29 pending changesets; audited at `05d5539b9`), Trains 4.2, 5, 6, 7, and 8 foundations landed on `dev`.
- `09-UNIFIED-PROGRAM.md` still stopped at the `2026-12-19` amendment (pre-Trains 4.2–8 completion).
- A strictly read-only source audit (Item 190) showed that the strategic gap is no longer missing architecture — it is dormant, split-brain, or subtly broken wiring in the six differentiator packages (`cost`, `observability`, `eval`, `reactive-intelligence`, `memory`, `verification`) plus four last-mile Cortex/Runtime items (Items 185–188).

## Verified differentiator root gaps (`origin/dev` @ `05d5539b9`)

| Package | Root gap verified in source |
|---|---|
| **`@reactive-agents/cost`** | `CostServiceLive.recordCost` never calls `budget.record()`; `budget.hydrate()` is never called; `pre-loop-dispatch.ts` calls `checkBudget(0, ...)`; `CostEntry` drops `cacheReadTokens`/`cacheWriteTokens`; `PROVIDER_TIERS` holds stale model names; Cortex `/api/budgets` computes spend from its own `runs` table (split-brain). |
| **`@reactive-agents/observability`** | `observability-service.ts` wraps `setupOTLPExporterEffect` with `Effect.orDie`; `otlp-exporter.ts` hardcodes `serviceVersion ?? "0.6.3"`; `CortexReporter` (`scrubReceiptEvent`) only redacts `RunReceiptRecorded` rather than all outbound events; no live HTTP OTLP E2E test. |
| **`@reactive-agents/eval` ↔ Cortex** | Parallel grading stack violates C4 ("One Instrument"): Cortex defines its own `Expectation` union, `eval-rubric-judge.ts`, and `EvalRunService` (`sleep(400)` polling) with lossy export; never projects the 4 zero-token `RunLedger` dimensions; never invokes `EvalService.checkRegression`/`EvalGate` or `summarizeRepeats`. |
| **`@reactive-agents/reactive-intelligence`** | `controller.earlyStop` and `LearningEngineOptions.skillSynthesis` default `true` without cross-tier Lift-Rule / P1 `transfer` receipts; `subscribeEntropyScoring` (already `scoresEntropyInline`-guarded) is unwired in `runtime.ts`, leaving non-kernel strategies unscored; RI telemetry/calibration/skills are invisible in Cortex. |
| **`@reactive-agents/memory`** | Honest-Claims violation in `searchVector`: JSDoc claims `sqlite-vec` KNN while the implementation runs an unbounded full-table `SELECT *` + pure-JS cosine loop; Zettelkasten links/traversal are invisible in Cortex `Soul & Memory`. |
| **`@reactive-agents/verification`** | `runtime/src/engine/phases/verify.ts` catches all errors and fabricates `overallScore: 0.45`, `riskLevel: "high"` with no `status: "errored"` discriminator or `emitErrorSwallowed`; disconnected from C5 `RunAssessmentContract`; `useLLMTier` lacks an escalation-only mode. |

## Ruling

1. **Close Trains 4.2–8 foundations on `dev`** in `09-UNIFIED-PROGRAM.md` §4.3 (recorded 2026-12-21).
2. **Sequence Waves 1–3 (Differentiator Hardening & Cortex Convergence) ahead of cutting `v0.23.0` and Arc 4 flywheel work** in `09-UNIFIED-PROGRAM.md` §7.1:
   - **Wave 1 — Differentiator Truthfulness & Single-Instrument Unification:** root fixes across `cost`, `observability`, `memory`, `verification`, `reactive-intelligence`, and C4 `eval`↔Cortex `/api/evals` unification.
   - **Wave 2 — Cortex Full-Potential Surfacing, Live Fleet Execution & Hardening:** wire `executeGovernedDelegationPlan` into Cortex Orchestrator/Peer Bots (Item 185); surface Cost cache-savings, RI Entropy/Calibration/SkillGuard, Memory Zettelkasten Graph, and C5 Verification in Cortex (UI + Chat parity); decompose `chat-session-service.ts` (1,406 LOC) and add repeatable local-Ollama E2E smoke harness (Item 186).
   - **Wave 3 — External Cortex MCP Facade & `v0.23.0` Release:** ship opt-in thin External Cortex MCP Server over shared Cortex services (Item 187); cut `v0.23.0` with full docs truthfulness refresh (Item 188).
   - **Post-`v0.23.0` — Arc 4 Validated Flywheel & Remaining Owner-Gated Proof:** Phase 7B learned policies/skills behind P1 (`#403`) + P2 (`#414`), `τ-bench` multi-turn receipt, Postgres `RunStore` (`#313`), and semver window decision (`#288`).

## Consequences

- No invariant in `09` §2 is weakened. The Lift Rule, Safety-Guard Rule, Learning-Evidence Rule (P1 `#403`), Honest-Claims Law, and four token/cost invariants all remain in force.
- `ROADMAP.md` and `wiki/Hot.md` are refreshed in the same pass to reflect `origin/dev` and the ratified Waves 1–3 gate ahead of `v0.23.0`.
- `v0.23.0` tagging/publishing remains owner-gated via `bun run release:dry 0.23.0` after Waves 1–3 land.
- This decision does not weaken honest caveats on remaining unmeasured/unstarted items (`τ-bench`, Postgres `RunStore` `#313`, multi-agent lift bench, `claude-sonnet-4-6`/`gpt-4o-mini` reliability cells).

## Evidence

- Ratified synthesis: `canonical-plan-refresh-item-190.md` (Item 190, audited at `origin/dev` `05d5539b9`, 2026-12-21).
- Current `origin/dev`: `de56a7b01` (148 commits since `v0.22.0` tag `70e192616`, 29 pending changesets).
