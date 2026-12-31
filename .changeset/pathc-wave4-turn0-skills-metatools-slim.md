---
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
---

Slim Turn-0 prompt overhead for local context windows: cap `<available_skills>` at 1,200 chars with a deterministic sorted name-only fallback, compact the 6 meta-tool wire schemas by 45.3% losslessly, omit `activate-skill` when zero skills are available, and defer `brief`/`find` on short-horizon `auto`-mode Turn 0.
