---
"@reactive-agents/a2a": patch
"@reactive-agents/channels": patch
"@reactive-agents/cli": patch
"@reactive-agents/core": patch
"@reactive-agents/cortex": patch
"@reactive-agents/cost": patch
"@reactive-agents/diagnose": patch
"@reactive-agents/eval": patch
"@reactive-agents/gateway": patch
"@reactive-agents/guardrails": patch
"@reactive-agents/health": patch
"@reactive-agents/identity": patch
"@reactive-agents/interaction": patch
"@reactive-agents/judgment": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/memory": patch
"@reactive-agents/observability": patch
"@reactive-agents/observe": patch
"reactive-agents": patch
"@reactive-agents/prompts": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/replay": patch
"@reactive-agents/runtime": patch
"@reactive-agents/testing": patch
"@reactive-agents/tools": patch
"@reactive-agents/trace": patch
"@reactive-agents/verification": patch
---

Raise the declared `effect` range from `^3.10.0` to `^3.15.0` in every package that declares it (#387).

The code already needed newer Effect than the old floor claimed: the background-work registry (#386) uses `FiberSet.awaitEmpty` (effect 3.13.0), and `agent-stream.ts` uses `Stream.toAsyncIterable` (effect 3.15.0), the highest-version API the source imports. An adopter resolving effect 3.10 to 3.14 would hit a missing function at runtime. The repo itself pins 3.22.4, so CI could not see the gap. If you pin effect below 3.15, upgrade to `^3.15.0`.
