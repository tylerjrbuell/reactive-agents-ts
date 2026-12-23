---
"@reactive-agents/tools": minor
---

Tool policy can now classify risk per call, not only per tool name.

`ToolEffect` gains a `"destructive"` member (`read | write | destructive | unknown`). An MCP tool annotated `destructiveHint: true` resolves to `"destructive"`; unannotated tools stay `"unknown"` (fail closed). `ToolDefinition` takes an optional `effectOf(args)` classifier, and the new `resolveToolEffect(def, args)` returns `def.effectOf?.(args) ?? toolEffect(def)`, so one tool can report `read` for one call and `destructive` for another.

`ToolPolicyConfig` takes an optional `effects` map of rules keyed by effect. Precedence is exact tool name, then most specific glob, then `effects[effect]`, then `defaultAction`. `ToolService.execute` resolves the effect of each call and passes it on the `ToolPolicyRequest`; the `ToolPolicyDecision` carries it back. With `effects` unset, policy behavior is unchanged.
