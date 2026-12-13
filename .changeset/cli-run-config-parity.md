---
"@reactive-agents/runtime": patch
"@reactive-agents/cli": patch
---

Close cross-feature and CLI parity gaps pinned by issue #314:

- `withObservability()` and `withDurableRuns()` now merge options across repeated calls instead of wiping prior `file`, `logModelIO`, `checklist`, or `dir`/`checkpointEvery` settings.
- `runStream(task, { outputSchema, outputSchemaOptions })` now honours `mode: "grounded"` (`provenance`, `confidence`), `abstainBelow`, and `onParseFail: "throw"` (`StreamError`).
- `rax run --agent <file>` now preserves agent-file `observability` and `durableRuns` settings, passes `outputSchemaOptions`, honours `features.streaming`, and exits `2` naming daemon/server-only (`gateway` schedules/ports, `channelRoutes`, `healthCheck`) or deprecated no-op fields instead of dropping them silently.
