---
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
---

Arc 2 boundary hardening (GH #327):

- **Multi-tool batch approval atomicity**: When a single assistant turn or parallel batch requests multiple tool calls and one or more require block-mode approval (including live `detach` waits), all gated calls in the batch are resolved up front before any sibling invokes `ToolService.execute`. If any gated call is denied (explicitly, by missing handler, by error/defect, or by timeout), the entire batch aborts atomically so no sibling executes out-of-order or partially.
- **Fail-closed policy & approval hooks**:
  - `ToolApprovalGate` now supports optional `timeoutMs` and `evaluateToolApprovalGate`, failing closed with `ToolAuthorizationError` on synchronous throws, defects, errors, or timeouts.
  - `shouldGate` fails closed when a `requireFor` predicate throws, and `resolveBlockApproval` enforces `policy.timeoutMs` and catches handler failures/defects fail-closed directly in the kernel.
  - `runPhaseHooks` / `runBeforeActHooks` support `onFailure: "block"` and `timeoutMs` (defaulting `before act` policy hooks to fail-closed).
  - `.withHook()` (`LifecycleHook`) now supports `onFailure: "block" | "ignore"` and `timeoutMs`, blocking execution (`guard_stop` on kernel turns, `HookError` on engine phases) when a fail-closed hook throws, rejects, or times out.
- **Compaction deferral during pending approvals**: Context compaction (`compact()` / `compactHistoryStage`) now defers while `pendingApproval` is active (automatically threaded from `state.meta.awaitingApprovalFor`), and protects unanswered assistant `toolCalls` blocks so pending tool-call IDs and rationale are never summarized away mid-gate.
