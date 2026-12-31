---
"@reactive-agents/cortex": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/tools": patch
---

Fix five live Cortex trace root causes (Path C Wave 7a):

1. Slim default short-horizon Cortex Chat `auto` Turn-0 active tool surface to `<= 11` tools (deferring `todo`, `manage-processes`, `spawn-agent`, `spawn-agents`, `manage-agents`, and `request_user_input` while keeping them discoverable via `discover-tools` and included on `longHorizon`, explicit tool selection, or delegation config) and add a compact `<= 160`-char deferred built-in tools line to trailing `Pre-Act Orientation` without mutating `systemPrompt`.
2. Emit truthful zero-ok guidance on `exit_gate` no-tools answer turns, prevent 0-ok `dispatcher_early_stop` / rejected runs from shipping stale `tool_use` continuation preambles as `status: "success"`, and populate `outcome.verifierVerdict` accurately.
3. Relax low-pressure observation masking so modest (`<= 4,000` char) tool outputs stay unmasked below `55%` of `contextWindow` while preserving masking for `> 4,000` chars or `>= 55%` utilization and KV-prefix stability.
4. Make `todo` empty-list responses for `start`/`done`/`complete`/`update` non-baiting (stop instructing the model to call `todo` with `action: "add"`).
5. Surface timed-out/killed `shell-execute` calls as `ok: false` with upfront rejection of literal `sleep <n>` exceeding command timeout, record human-denied tool calls as `success: false` / `ok: false` with explicit non-retry guidance, and classify bounded short literal `sleep` (`<= 10s`) as read-only while keeping `> 10s`, variable durations, and compound mutations guarded.
