---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/tools": patch
"@reactive-agents/ui-core": patch
---

A tool call that succeeds but returns nothing no longer counts as evidence for the answer. When every successful call of a run came back empty, the receipt now grades the run `partially-grounded` instead of `tool-grounded`, and the answer carries a flag. The grade is about the run's evidence, so an honest "the tool returned nothing" gets it too, and the flag text is worded to be true in both cases. `null`, `[]`, `{}` and results with an image or a file still count as content. The model now reads "(no output)" for an empty result, and an MCP tool that replies with an empty `content` list gives an empty result instead of the raw JSON.

Under `plan-execute-reflect` and `blueprint`, a plan step whose tool succeeded and returned nothing counts as done, and the answer says that the call returned no output.
