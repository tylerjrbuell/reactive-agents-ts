---
"@reactive-agents/docs-mcp": patch
---

Harden kind-aware bare-term ranking in `@reactive-agents/docs-mcp`: cap per-entry heading bonus and suppress secondary boost for `mixed` non-explanation pages on strong explanation queries (`"what is ..."` / `"why ..."`), ensuring explanation pages reliably outrank how-to pages with a deterministic margin.
