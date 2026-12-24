---
"@reactive-agents/cortex": patch
---

Cortex now records the tool posture of every run it starts. Desk runs (`POST /api/runs`), chat turns (tool loop, direct reply and streaming), gateway fires and delegated peer runs pass the posture they already resolve to the framework as the run option `toolPosture`, so `run-started.config.builder.toolPosture` shows it. Before this, nothing in Cortex wrote it and the field was always missing from Cortex runs. A desk run that chose no posture still records none. The option is measurement only: Cortex still sets the real approval policy.
