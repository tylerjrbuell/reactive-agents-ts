---
"@reactive-agents/channels": minor
---

`ChannelTurnAcknowledged` events from the channel router now carry `text`: the acknowledgement actually sent to the channel, after sanitizing, for every source (`canned`, `narration`, `model`). After a model-ack fallback it is the canned text that went out, not the failed model output. It is never the sender's inbound message. Activity views can now show the narration or model-written ack instead of only the canned line.
