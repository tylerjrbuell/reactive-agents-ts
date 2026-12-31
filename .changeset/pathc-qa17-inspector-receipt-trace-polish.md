---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/cortex": patch
---

Path C QA Round 17 inspector, receipt, context meter, and trace telemetry polish: default `ChatTraceDrawer` to the latest assistant turn when opened without an explicit `turnId` (preserving explicit receipt-pill selection), render a muted meta-tool summary chip (`Meta-tools: activate-skill (1 ok)`) in the receipt `Tools used` section when external `toolsUsed` is empty while preserving `Ungrounded` / `verified: false`, dismiss `ChatContextMeter` popover cleanly on keyboard `focusout` outside trigger and popover, and record strictly optional additive `systemPromptChars` and `availableSkillsChars` on `llm-exchange` events.
