---
"@reactive-agents/runtime": minor
---

The model-written channel acknowledgement side call is removed. It ran a separate completion beside the turn, and on a live Telegram route that completion answered the question itself, then the real turn answered differently. Channel acks now come only from the agent's own pre-tool narration (or the canned text); no ack source runs a completion of its own. Removed: `makeAcknowledge` (no longer exported), `ChannelAgentHandle["complete"]`, and the per-call `thinking` and `purpose` options on `makeChatComplete`, which existed only for the ack. `toChannelHandle` and `drainWithNarration` are unchanged otherwise. Routes configured with `ack.source: "model"` resolve to narration (see the `@reactive-agents/channels` change).
