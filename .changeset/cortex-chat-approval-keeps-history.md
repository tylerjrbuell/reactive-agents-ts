---
"@reactive-agents/cortex": patch
---

Cortex chat: approving or denying a paused tool call now continues the turn instead of restarting it. The tool calls, narration and strategy steps from before the pause stay in the thread (live and after a reload), and a second gate on the same run keeps the full history.
