---
"@reactive-agents/vue": minor
"@reactive-agents/ui-core": minor
---

The Vue binding now has the durable rails, at parity with the React hooks: `useRun` (start a run, follow its state, cancel, reattach), `useResumableRun` (reattach to a durable run after a reload, replaying from a cursor), `useInteractions` (answer a pending question), `useTaskInbox` (list durable runs, with optional polling), `useRunCost` and `useRunSteps`. Until now a Vue app had to build these on `@reactive-agents/ui-core` itself.

Option names and return fields match the React hooks; state comes back as read-only refs (`state.value.status`, `pending.value`). `auto` and `attach` start after mount, so a server render opens no stream, and the stream is aborted when the component unmounts (or the effect scope is disposed). `useRunCost` and `useRunSteps` take the `state` ref from `useRun`, a getter or a plain state, and return a computed ref. The root also re-exports `respondToInteraction` and `decideApproval` (answer an approval gate from `state.pendingApproval`) and the `RunState`, `UiStreamEvent`, `UiRunStatus`, `PendingInteractionWire`, `InteractionResult` and `FetchLike` types.

`@reactive-agents/ui-core` gains `runCost(state)`, `runSteps(state)` and the `StepEntry` type: the cost and step-timeline views of a `RunState`, so every binding derives them from one place.

`@reactive-agents/vue` now declares its real Vue floor, `>=3.2.0` (it read `>=3.0.0`): the run composables clean up with `onScopeDispose`, which Vue added in 3.2.
