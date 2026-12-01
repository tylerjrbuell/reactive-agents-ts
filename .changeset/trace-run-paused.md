---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

Traces record a run paused at an approval or input gate as a `run-paused` event (gate, tool name or interaction kind, iteration, duration), mapped from core's `RunPaused`. `rax-diagnose cause` reads it as `paused/awaiting-approval` or `paused/awaiting-interaction`, and attribution reads the run as not failed. Traces recorded before the event existed are still read as paused from their last pause decision.
