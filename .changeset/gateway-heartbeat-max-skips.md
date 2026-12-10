---
"@reactive-agents/gateway": patch
---

`gateway.heartbeat.maxConsecutiveSkips` now takes effect: the adaptive heartbeat policy forces a beat to run after that many skipped beats in a row. Before, the setting was ignored and the default of 6 always applied.
