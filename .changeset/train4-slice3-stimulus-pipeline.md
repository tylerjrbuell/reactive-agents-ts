---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add Train 4 Slice 3 persistent-bot stimulus and wait primitives onto `@reactive-agents/runtime` (re-exported by `reactive-agents`): `StimulusEnvelope` (`Effect.Schema`) separating runtime-vouched metadata from length-capped untrusted external payloads with nonce-fenced `renderFencedStimulusPrompt` breakout neutralization; zero-token `StimulusPipelineService` (`dedupe`, `debounce`, `edgeTrigger` + cooldown, `precheck`, `quietHours`, `cancelOn`) persisting all 7 `StimulusEvaluated` outcomes to the C1 `RunStore`; and unified durable `WaitService` (`event OR deadline`) backed by SQLite `durable_waits` with unique ledger dedup keys, at-most-once wakeup delivery, and `TestClock`-compatible Effect racing.
