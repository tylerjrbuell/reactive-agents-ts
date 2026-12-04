---
"@reactive-agents/core": minor
---

Add the steering contract: `SteeringMessage` and `UnconsumedSteering` types, an optional `RunControllerLike.drainSteering()`, and the `UserSteeringQueued` and `UserSteeringApplied` events. A steering message is user input queued onto a live run and applied at the next iteration boundary. All additions are optional and additive.
