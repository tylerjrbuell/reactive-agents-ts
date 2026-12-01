---
"@reactive-agents/reasoning": patch
---

A plan-execute step no longer ends just because every tool it lists has succeeded once. A step that looks up five cities with one tool, one call per turn, used to stop after the first city. The step now ends on the model's answer through the shared exit gate, like every other kernel pass. The internal `exitOnAllToolsCalled` kernel option and its `loop_detected:all_tools_called` terminator are removed. Recorded runs never showed that terminator: the tool list always carried an uncalled `discover-tools`, which kept the exit from firing.
