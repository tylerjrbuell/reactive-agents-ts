---
"@reactive-agents/channels": minor
---

The `"model"` route acknowledgement source is retired. A route saved with `ack.source: "model"` still loads, but it now behaves exactly like `"narration"`: the agent's own first pre-tool narration goes out the moment it arrives, else one canned line (default `"Still working on it…"`) after `afterMs` (default 20 s). The router no longer makes a second, history-less completion beside the turn. Small models answered the question in that side call instead of acknowledging it, and the real turn then answered differently. `validateRoutes` logs one warning per process when a route still uses `"model"`; `ack.modelTimeoutMs` is ignored.

Breaking for resolver authors: `RoutedSession.acknowledge` is removed, and `ChannelTurnAcknowledged` no longer reports `source: "model"`, `ackFallbackReason` or `ackLatencyMs` from the router. To silence the warning, set `ack.source` to `"narration"` (or `"canned"` for a fixed line).
