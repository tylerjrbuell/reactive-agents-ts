---
"@reactive-agents/reasoning": patch
---

A strategy switch now carries the demand-policy `num_ctx` high-water mark (`meta.numCtxHighWater`) into the switched pass. Before, the switch reset it, so an Ollama run with `numCtxPolicy: "demand"` could grow `num_ctx` again after the switch and force an extra model reload.
