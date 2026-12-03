---
type: report
status: complete
created: 2026-12-02
tags: [stop-reason, budget, agent-result, cortex, v0.20.0, investigation]
---

# How a budget stop is reported today (investigation, no code change)

The owner asked to investigate before building a typed `stopReason`. This report traces how a run stopped by its token or cost budget (`.withBudget`) is reported, against a run stopped by its iteration cap (`maxIterations`). The trace was a read-only Explore pass on 2026-12-02, at dev `7ff358438`.

## Bottom line

`AgentResult.terminatedBy` is `"max_iterations"` for a token budget stop, a cost budget stop, a pre-call budget refusal and an iteration cap alike. The kernel's `deriveTerminatedBy` (`packages/reasoning/src/kernel/loop/terminate-reason.ts`) narrows `budget_exceeded` to `max_iterations`, and the public `TerminatedBy` union (`packages/core/src/types/result.ts`) has no budget member.

The real cause lives only in untyped strings:

- `AgentResult.error`, prose starting `budget_exceeded: tokens N ≥ tokenLimit M`;
- `AgentCompleted.terminationReason: string`;
- `metadata.extensions.terminalOutcome`, typed `unknown`.

Every consumer recovers the cause with regex or an exact string match, and each one covers a different subset.

## Concrete defects (user-visible)

1. **Durable runs mislabel a budget stop as an iteration cap.** `run-interrupt.ts` sets `stop.reason = "max_iterations"` whenever `terminatedBy === "max_iterations"`. That includes every budget stop. `ui-core` `budgetHeadline` then tells the user the run "reached its iteration limit" and offers more iterations.
2. **Timeout killswitch stops are classed `"error"`, not `"timeout"`.** `failureKind` regexes the closed enum, which never contains `timeout`.
3. **Cortex budget rows miss three causes:**
   - the `budgetLimit()` killswitch, whose raw reason is `budget-limit:...`;
   - the `budget_terminal` pace exit;
   - token-only caps. Their cap is parsed from `costLimit $` text in `error`, so these rows show "$0" or a generic message.
4. **Docs are wrong in four places:**
   - `reference/builder-api/agent-runtime.md` lists the wrong `BudgetExhausted` fields. The real ones are `budgetType, limit, used, timestamp`.
   - `features/gateway.md` gives the `BudgetExhausted` meaning for gateway only.
   - `reference/builder-api/agent-result.md` does not say that `max_iterations` also covers budget.
   - The `cortex-studio` skill says "ends as stopped", but the durable status is `failed`.

   `features/cost-tracking.md` states the ambiguity correctly.

## Surfaces

| surface | field | type | budget stop | iteration cap |
|---|---|---|---|---|
| `AgentResult` | `terminatedBy` | closed union, no budget member | `max_iterations` | `max_iterations` |
| `AgentResult` | `error` | string | `budget_exceeded: ...` | `Maximum iterations (N) exceeded` |
| `AgentResult.metadata.extensions.terminalOutcome` | `terminatedBy`, `authority` | `unknown` / `string` | `budget_exceeded`, `budget` | `max_iterations`, `strategy-exhausted` |
| `AgentResult.stop` (durable) | `kind`, `reason` | `RunStopKind`, string | `budget`, `max_iterations` (wrong) | `budget`, `max_iterations` |
| `AgentCompleted` | `terminationReason` | string | `budget_exceeded` | `max_iterations` |
| `BudgetExhausted` event | `budgetType`, `limit`, `used` | `budgetType: string` | fires per exhausted dimension | does not fire |

## Options

- **A. Minimal, for 0.20 (recommended).** Fix the mislabel at the one place it is computed. `run-interrupt.ts` reads the kernel's raw `terminalOutcome` for budget stops, as it already does for user stops, so `stop.reason` says `budget_exceeded` (tokens or cost) and `timeout` is classed `timeout`. Fix the four doc errors as well. Runtime and docs only; no new public type.
- **B. Typed stop cause, for 0.21.** Add an optional, closed `stopCause` to `AgentResult` and mirror it on `AgentCompleted`. It is projected from the kernel's `TerminateReason` plus the killswitch prefixes: `budget_tokens`, `budget_cost`, `max_iterations`, `timeout`, `guard_stop`, `llm_error`, `user_stop`, and so on. Optionally add `budget?: { kind, limit, used }`. Then `run-interrupt`, `ui-core` and Cortex switch on the field and drop their regexes. This touches core, reasoning, runtime, ui-core and Cortex.

Unverified: whether the arbitrator's `budget_exceeded:` text reaches `AgentResult.error` on every path, and the public `terminatedBy` on the `budget_terminal` pace exit (probably `end_turn`).
