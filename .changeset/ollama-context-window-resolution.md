---
"@reactive-agents/llm-provider": patch
---

Ollama models probed through `/api/show` now get their working context window (`num_ctx`) from what the Ollama server reports, not from a fixed 32K cap. A `num_ctx` set in the model's Modelfile is used as-is. If a runner for the model is already loaded with a larger context, the probe uses that size, because the runner shows that size fits in memory. The window never goes above the model's native `context_length`. When the server reports neither, the window stays at `min(native, 32768)`. An explicit `numCtx` on the agent or request still overrides all of this. Capability rows cached by older probes are probed again. Models listed in the built-in static table are not probed and keep their listed values.
