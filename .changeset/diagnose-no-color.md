---
"@reactive-agents/diagnose": patch
---

`rax-diagnose` output now honors `NO_COLOR` (non-empty value disables ANSI colors), in addition to the existing non-TTY fallback.
