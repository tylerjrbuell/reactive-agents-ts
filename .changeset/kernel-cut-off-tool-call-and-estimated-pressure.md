---
"@reactive-agents/reasoning": patch
---

A model reply cut off at the output budget while it was still writing a tool call's arguments no longer runs or refuses the partial call. The kernel re-runs the iteration with the raised output budget. If the reply is cut off again, the model's next request says that its reply was cut off at N output tokens before the tool arguments finished, and asks it to write the content in smaller parts. Before this change, the cut call was refused with "it had no arguments", which gave the model nothing to fix.

The kernel now publishes `ContextPressure` on every correlated call that reports prompt tokens. A model with no known window now gets a reading from the fallback window, marked `windowSource: "estimated"`, where before it got no reading at all. Every reading carries `windowSource`.
