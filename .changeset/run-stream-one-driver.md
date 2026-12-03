---
"@reactive-agents/react": patch
"@reactive-agents/svelte": patch
"@reactive-agents/vue": patch
"@reactive-agents/ui-core": patch
---

A run stream that was replaced or cancelled can no longer write into the run state. In React `useRun`, Svelte `createRun` and Vue `useRun`, starting a second run while the first was still streaming could show the first run's text or a `cancelled` status over the new run, and an event arriving after `cancel()` could turn a cancelled run back into a completed one. The three bindings now share one stream loop, ui-core's new `createRunDriver(publish)` (`start`, `cancel`, `dispose`), where only the latest `start` may publish.

Svelte `runSteps` now shows a finished tool call as one row. It listed the call twice, once as started and once as completed. Svelte `runSteps` / `runCost` and React `useRunSteps` / `useRunCost` now return ui-core's `runSteps` / `runCost`, and both packages' `StepEntry` type is ui-core's (same fields).

Svelte `createInteractions` sends its answer through ui-core's `respondToInteraction`, like React and Vue. `respond` resolves `{ success, output }` only; extra fields in the server's reply are no longer passed through.

The `useInteractions` / `createInteractions` docs now say what happens after an answer: the stream that reported the pause has ended, so call `reattach(runId, lastSeq)` to follow the rest of the run (the Vue doc said the stream carries on).
