---
"@reactive-agents/runtime": patch
---

Calibration and the RunReport no longer count the harness's own tool calls as model behavior. Input prefetch's file reads (`ToolCallCompleted.initiator === "harness"`) were grouped as one batched model reply, so a run with prefetch on reported a parallel model reply that never happened. The run observation and RunReport now skip harness-made calls for parallel replies, argument validity, classifier accuracy, tools used, tool count and thought-to-action ratio. The debrief, receipt, success checks and memory flush still include them.
