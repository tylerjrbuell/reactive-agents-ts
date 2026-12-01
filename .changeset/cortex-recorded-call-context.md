---
"@reactive-agents/cortex": minor
---

The Context tab and the LLM call inspector read the per-call data the framework now records. Context slices come from recorded section sizes scaled to the provider's input count (badged recorded, or estimated for older traces), the window uses the call's own recorded `contextWindow`, and cached input tokens show on the call. A new Context changes list shows what the window dropped, compacted or spilled before each call. The inspector joins tool runs and signals to their call by the recorded call id, takes the call's lane from its recorded purpose, and the Tools section shows each tool schema's size, a "schema changed" marker and the full schema body. Traces without these fields look and behave as before.
