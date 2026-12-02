---
"@reactive-agents/trace": patch
---

New export `eventActivityKeys(event)` returns the harness activity keys one trace event contributes, so tools can locate where a mechanism fired inside a run (for example, to fork a recorded run at that point).
