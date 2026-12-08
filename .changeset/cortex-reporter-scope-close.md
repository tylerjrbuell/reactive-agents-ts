---
"@reactive-agents/observability": patch
---

`CortexReporterLive` now stops forwarding and stops its reconnect loop when its layer scope closes. Before, a reporter nobody disconnected reconnected forever and kept writing to whatever the global `WebSocket` produced later (the cause of a CI flake where a test saw 47 frames instead of 1).
