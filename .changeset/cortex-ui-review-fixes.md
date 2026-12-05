---
"@reactive-agents/cortex": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/vue": patch
"@reactive-agents/svelte": patch
---

Continue in chat from a run Cortex did not start carries only the run's provider, model, max iterations and strategy; the terminal, directories, saved MCP servers, system prompt, advanced config, tools, approval policy, persona, skills and guardrails wait for the user's confirm. A run counts as started by Cortex only when Cortex wrote its launch snapshot, so a reporter naming a saved agent's id or a chat session id gains nothing. The server drops those keys from `POST /api/chat/sessions` (`withheld` names what it dropped) unless the body sets `confirmExternalRunCapabilities`, which the run view sets only after the user confirms a list of them. A chat turn reloaded from storage keeps its "N of M iterations". A steering request names the run it steers, so one that races a turn boundary can no longer land on the next turn, and a late answer no longer leaves a stuck "Queued" chip. A parked slash command is sent first, ahead of unapplied steering text. A case saved from an external run says that only provider, model and strategy are pinned, and a receipt reaching Cortex by two routes is stored once even when one copy was pattern-redacted.

`@reactive-agents/ui-core`: `createSteer` answers `unreachable` (new `SteeringRejection` reason) for a network error, a 5xx or a reply that is not JSON; `no-live-run` now means the server said so. `@reactive-agents/vue`: `useAgentStream` posts `{ text, runId }` to `steerUrl` with the stream's `requestInit` headers, as React and Svelte do. `@reactive-agents/svelte`: `createAgentStream` no longer rewrites a `steerUrl` receipt into a stream event, which made every steer answer `no-live-run`.
