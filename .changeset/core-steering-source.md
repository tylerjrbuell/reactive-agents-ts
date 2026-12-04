---
"@reactive-agents/core": minor
---

Steering messages can record who sent them. `SteeringMessage` and the `UserSteeringQueued` event gain an optional `source` (`SteeringSource`: kind `channel`, `a2a`, `mcp`, `cortex` or `api`, plus optional platform, sender id and route id). A new `ChannelSteerQueued` event reports a channel message offered to a live run, with sender identifiers and whether the queue accepted it, never the message text. Both additions are optional and do not affect existing producers.
