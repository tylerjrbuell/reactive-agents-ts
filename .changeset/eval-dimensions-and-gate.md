---
"@reactive-agents/eval": minor
"@reactive-agents/cli": minor
---

Add four deterministic `RunLedger` projection dimensions and BYO `rax eval gate` on the unified C4 report shape:

- **4 new `@reactive-agents/eval` dimensions** (pure projections over existing `RunLedger` facts, zero new runtime instrumentation, zero LLM judge calls):
  - `context-efficiency-ratio` (`projectContextEfficiencyRatio` / `scoreContextEfficiencyRatio`): ratio of productive context units (executed tool results and activated skills) against context churn (evicted compaction refs, truncated result renders, duplicate gather invocations, compaction-no-shrink stalls, and refused/guard-blocked turns).
  - `verification-cost-overhead` (`projectVerificationCostOverhead` / `scoreVerificationCostOverhead`): fraction of ledger work spent on `verification-retry` passes and rejected or extra non-terminal verdicts (score `1 - overheadRatio`).
  - `trajectory-recovery-rate` (`projectTrajectoryRecoveryRate` / `scoreTrajectoryRecoveryRate`): recovery fraction across mid-run disruptions (failed tool calls, rejected verdicts, blocked requirements, strategy handoffs, and guard refusals).
  - `memory-hygiene-index` (`projectMemoryHygieneIndex` / `scoreMemoryHygieneIndex`): cleanliness of claim grounding (`grounded: true` vs `false`), memory/recall tool operations (unique successful ops vs failed ops and duplicate writes), and compacted-ref resolvability.
  - `projectLedgerDimensions(ledger)` projects all four dimensions in one pass, and `EvalService` scores them deterministically whenever listed in suite/case dimensions (accepting optional `runLedger` on `SuiteAgentRunner` results and `runCase` metrics).
- **C4 unified report & lift-gate in `@reactive-agents/eval`**:
  - Added Effect-Schema-validated `EvalGateReport`, `EvalGateCell`, `LiftPolicy`, `GateVerdict`, `evalRunsToGateReport`, `parseEvalRunJson`, `evaluateLiftGate`, `formatGateReceipt`, `formatGateJson`, `decideGateExitCode`, and `EvalGateLedger` helpers.
- **BYO `rax eval gate` and `rax eval run --output`**:
  - `rax eval run` accepts `--output <EvalRun.json>` to persist serialized runs.
  - `rax eval gate` now works from any npm install (no private `@reactive-agents/benchmarks` dependency required) across three modes: saved BYO run pairs (`--baseline a.json --candidate b.json`), live BYO suite gating (`--suite s.json --baseline a.json`), and unified report files (`--report r.json --baseline v1 --candidate v2`), with `--json`, `--strict`, `--max-regression`, `--min-runs`, and `--ledger` support.
  - `rax eval ledger` falls back to `@reactive-agents/eval`'s ledger loader/formatter outside the monorepo.
