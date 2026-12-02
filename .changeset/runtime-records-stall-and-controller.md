---
"@reactive-agents/runtime": patch
---

`run-started.config` now records the stall threshold, the reactive controller flags and the disabled guards a run used. JSON agent configs keep the new fields.

- `mechanisms.stallThreshold` (every run): the stall threshold the kernel uses. A `.withStallPolicy({ stallThreshold })` value is used as is. Unset, it is 4 when a reactive controller is composed and 2 when none is, scaled to `maxIterations` under `.withLongHorizon()`.
- `mechanisms.reactiveController` (only with reactive intelligence on): `{ composed, earlyStop, strategySwitch, toolFailureRedirect }`, resolved from `.withReactiveIntelligence({ controller })` by the same per-key merge the controller layer uses. Before, the record said only `reactiveIntelligence: true`.
- `mechanisms.disabledGuards` and `mechanisms.ignoredGuardIds` (every run, `[]` by default): the guards `.withHarness({ disabledGuards })` switched off, and configured ids that name no guard.
- `toConfig()` now keeps `stallPolicy.stallThreshold`; before, the round trip dropped it. The agent config schema accepts `stallPolicy.stallThreshold` and `reasoning.harness.disabledGuards`.
