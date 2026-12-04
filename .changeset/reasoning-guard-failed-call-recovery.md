---
"@reactive-agents/reasoning": patch
---

The repetition guard no longer treats a tool that only failed as repeated. Failed calls do not count toward the "already called N times" ceiling or the no-new-information streak, so a model correcting its arguments after errors keeps going instead of being pushed toward a final answer. An identical call that failed twice is still refused, and the refusal now says the call failed, quotes the start of its error and tells the model to change the arguments.
