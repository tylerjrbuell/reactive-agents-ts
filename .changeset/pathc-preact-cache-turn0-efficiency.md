---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Path C efficiency and verdict truthfulness improvements:
- Move Turn-0 Pre-Act Orientation out of the cacheable system prompt into trailing request-only PendingGuidance so `systemPrompt` and `promptPrefixHash` stay byte-identical across iterations.
- Compact wire descriptions for `todo`, `manage-agents`, `spawn-agents`, `spawn-agent`, and `cortex` without removing any parameter names, types, enums, defaults, or required flags, and defer `todo` out of the eager Turn-0 surface on short-horizon tasks (discoverable via `discover-tools`, eager on long-horizon or explicit request).
- Prevent `verifier-verdict` from emitting `verified: true` on `end_turn` runs where every executed non-meta tool call failed (`okTools === 0 && failedTools > 0`) while keeping zero-tool direct answers untouched.
