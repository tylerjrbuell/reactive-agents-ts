---
"@reactive-agents/core": minor
---

`ChannelTurnAcknowledged` gains an optional `text` field: the acknowledgement text actually sent to the channel, so activity views can show the agent's narration instead of only the canned text. The change is additive.

Deprecated: `ChannelTurnAcknowledged.source: "model"`, `ackFallbackReason` and `ackLatencyMs`. Nothing emits them since the model-written channel ack was retired, so they are always absent. They still compile and will be removed in the next breaking release; read `source` as `"canned" | "narration"`.
