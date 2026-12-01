---
"@reactive-agents/cortex": patch
---

Smoother scrolling on long runs: the trace Timeline now mounts only the rows on screen, call inspections are computed once per update and shared by the inspector and the context panel, the run store no longer keeps a second copy of every event payload, and the drawer scrim no longer blurs the page behind it.
