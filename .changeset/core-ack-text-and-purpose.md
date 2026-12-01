---
"@reactive-agents/core": minor
---

`ChannelTurnAcknowledged` gains an optional `text` field: the acknowledgement text actually sent to the channel, so activity views can show the agent's narration or model-written ack instead of only the canned text. `LlmCallPurpose` gains `"ack"`, the purpose for the channel router's opt-in model-written acknowledgement, so that side call can be traced as an `llm-exchange` and attributed. Both changes are additive; code with an exhaustive `Record<LlmCallPurpose, …>` or `switch` must handle `"ack"`.
