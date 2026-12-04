---
"@reactive-agents/ui-core": minor
"@reactive-agents/react": minor
"@reactive-agents/svelte": minor
"@reactive-agents/vue": minor
---

Steer a live run from any UI binding. ui-core's stream events gain `SteeringApplied` (`{ id, iteration }`) and `unconsumedSteering` on `StreamCompleted` and `StreamCancelled`, mirroring the runtime. ui-core adds `createSteer`, `parseSteeringReceipt`, and the `SteeringReceipt`, `SteeringRejection`, `SteerAdapter` and `SteerOptions` types. `useRun` (React, Vue), `createRun` (Svelte) and `useAgentStream` / `createAgentStream` take an optional `steer` adapter (for example `handle.steer`) or a `steerUrl` the host serves, and return `steer(text)`, which resolves with the framework's `SteeringReceipt`. With neither option it answers `no-live-run`. The framework ships no steering route; a `steerUrl` receives `POST { text, runId }`. ui-core also adds `iterationsLabel` ("10 of 10 iterations"), and `stopHeadline` / `reactLoopChip` use it when a host passes the run's iteration count and cap.
