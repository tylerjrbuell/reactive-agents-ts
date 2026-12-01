---
"@reactive-agents/runtime": minor
---

Channel acknowledgements are now traceable and have narration to forward. The opt-in model-written ack (`ack.source: "model"`) runs as an `llm-exchange` stamped `purpose: "ack"` instead of `"synthesize"`, so its tokens are attributed to acks in traces and diagnose. `makeChatComplete` and `ChannelAgentHandle["complete"]` accept an optional per-call `purpose`. Every channel-routed agent also gets one Environment line, "Chat replies: If you need tools, first say in one short sentence what you are about to do.", so the default narration ack has pre-tool text to send. It is added through the Environment block, so the agent's own system prompt and default persona are unchanged.
