---
"@reactive-agents/llm-provider": patch
---

`makeCircuitBreaker` now enforces `halfOpenRequests` in the `half_open` state: the breaker remains `half_open` until `halfOpenRequests` (clamped to at least 1) consecutive probe requests succeed before closing, and immediately re-opens on any failure during `half_open`. The default (`1`) preserves existing behavior.
