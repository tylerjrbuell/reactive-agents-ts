---
"@reactive-agents/reasoning": patch
---

Force `toolChoice: "required"` on 0-tool `thinking-runaway` retries when active non-`text-parse` tools are offered and `toolChoice` is unset (W6b-A), and preserve `taskId`, `iteration`, and `lastSystemPrompt` (with `withEnvContext(undefined)` fallback) through `extractObservationFacts` to prevent absent system-prompt exchanges and prompt-prefix hash splits (W6b-B).
