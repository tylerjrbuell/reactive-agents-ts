---
"@reactive-agents/replay": patch
---

Replayed runs reproduce the recording more faithfully: the stop reason is carried on the stream path, and replayed tool-call ids are unique per run, so the kernel no longer pairs an observation with the wrong action when a recording reused an id across model calls.
