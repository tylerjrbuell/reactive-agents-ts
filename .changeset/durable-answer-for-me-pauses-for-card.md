---
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Durable `answer-for-me` runs now default to the detach approval mode, so when the judge cannot decide (timeout, hang, red line) the run pauses with an approval card instead of being denied headless. An explicitly set `fastOllamaModel` now wins over a saved TypeSafe key when Cortex picks the judge backend.
