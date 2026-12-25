---
"@reactive-agents/cortex": patch
---

A background shell command that floods output no longer starves the Cortex server: it keeps responding and Stop answers promptly, and the retained output stays capped and marked truncated. The fix (backpressure on the shell tool's output capture) ships in `@reactive-agents/tools`.
