---
"@reactive-agents/core": patch
---

`SteeringRejection` (`queue-full`, `too-long`, `empty`, `no-live-run`) now lives in core and is exported, and the optional `ChannelSteerQueued.reason` field is typed as it instead of `string`. `UserSteeringQueued.text` stays and is now documented as user content on the bus: every subscriber and exporter sees it.
