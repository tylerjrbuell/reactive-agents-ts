---
"@reactive-agents/reasoning": patch
---

Models without native tool calling now run the tools they call. On the text-parse route (a provider that reports `supportsToolCalling: false`, such as `qwen2.5-coder:7b` on Ollama), a reply in the taught `<tool_use>` format used to be accepted as the final answer: the run ended `success` with the printed call as its output and no tool executed. The kernel now wires its tool-call resolver on every route, so a printed call is parsed against the run's tools and executed like a native call, and the printed markup is dropped from the deliverable text. A malformed call gets a reprompt instead of being delivered. A plain prose reply ends the run as before.
