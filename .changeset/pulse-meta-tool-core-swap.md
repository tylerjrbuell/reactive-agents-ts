---
"@reactive-agents/tools": patch
---

`pulse` now reads the shared `META_TOOLS` set from `@reactive-agents/core` instead of a private copy, so `todo`, `checkpoint`, `activate-skill` and `discover-tools` count as meta calls and no longer make `pulse` report grounded work.
