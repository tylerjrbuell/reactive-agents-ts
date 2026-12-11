---
"@reactive-agents/trace": patch
---

Context attribution no longer breaks when a provider omits cache-read token counts. An absent `cacheReadTokensIn` (as Gemini reports it) now counts as 0 instead of leaving the attribution unset, so `rax-diagnose` attribution stays well-formed for Gemini runs.
