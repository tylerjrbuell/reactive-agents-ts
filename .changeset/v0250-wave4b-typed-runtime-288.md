---
"@reactive-agents/runtime": minor
---

Narrow `ReactiveAgent.runtime` from `ManagedRuntime<unknown, never>` to a declared service union (`ReactiveAgentRuntimeR`) and unify throwing public facade methods on `runFacadeEffect` so failures reject with raw domain error identity rather than Effect's `FiberFailure` wrapper (`#288`).

### Breaking Changes

- **Typed `ReactiveAgent.runtime`:** `ReactiveAgent.runtime` is now typed as `ManagedRuntime.ManagedRuntime<ReactiveAgentRuntimeR, never>` instead of `ManagedRuntime.ManagedRuntime<unknown, never>`. Callers typing a structural subset of `ReactiveAgent` that only invoke requirement-free effects (e.g. `Effect.serviceOption(...)`) should narrow their `runtime` field from `ManagedRuntime<unknown, never>` to `ManagedRuntime<never, never>` (or `ManagedRuntime<ReactiveAgentRuntimeR, never>`).
- **Raw error rejection identity on public facade methods:** Public `ReactiveAgent` facade methods (`capabilities.audit`, `health`, `registerTool`, `unregisterTool`, `run`, `runStream`, `cancel`, `getContext`, `pause`, `resume`, `stop`, `terminate`, `subscribe`) now route through `runFacadeEffect` (with `AbortSignal` forwarding preserved on `run()`), rejecting with the exact raw domain error instance instead of an Effect `FiberFailure` wrapper. `dispose()` teardown semantics remain unchanged.
