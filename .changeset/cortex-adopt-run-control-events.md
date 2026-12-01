---
"@reactive-agents/cortex": patch
---

Pause, Stop and Terminate in the run view now follow the framework's own run-control events. When a run publishes `RunControlApplied`, the "Pausing…" / "Stopping…" / "Terminating…" state ends right then (not on a timer or the next status) and the header shows how long the run took ("Stopped in 230 ms"). The Timeline shows both `RunControlRequested` and `RunControlApplied` as control rows with their timestamps and latency, and a request that was never applied reads "not applied" once the run ends. Runs recorded without these events settle as before.
