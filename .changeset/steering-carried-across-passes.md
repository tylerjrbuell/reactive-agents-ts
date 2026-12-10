---
"@reactive-agents/reasoning": patch
---

Fix: steering now reaches plan-execute (also registered as plan-execute-reflect, the same function), reflexion and tree-of-thought. These strategies start kernel passes from fresh state, and the kernel used to decline the drain for them, leaving a queued message unapplied and reported as `unconsumedSteering` at run end. The kernel now applies the message at the first pass boundary that precedes a model call. `UserSteeringApplied` is still published once per message.

Across passes the kernel keeps the messages it applied in a run slot (`reasoning.appliedSteering`, per run, reset for sub-agents) and replays the ones a later pass's thread lacks, once, with no second event and no queue change. Outside a run scope nothing is carried.

What the tests prove: plan-execute carries a message from step A's pass into step B's thread exactly once (cut the carrier and it fails). Reflexion's improve pass is seeded from the generate pass's thread, so the message appears there exactly once without the slot. Tree-of-thought runs one kernel pass per run, so it applies the message in that pass and has nothing to carry. A second run does not replay a first run's message even with the same controller object.

Behavior change beyond the four strategies: when the reactive kernel switches strategy (opt-in `enableStrategySwitching`), the switched thread now replays steering applied before the switch (exactly once). Before, it was dropped.

Known gap: a plan-execute composite step without `toolHints` runs as a direct model call, never reaches a kernel pass boundary, and so never drains; steering queued then stays unconsumed. A message queued after the last pass boundary is also reported unconsumed. A durable resume under a new run controller does not carry earlier messages.
