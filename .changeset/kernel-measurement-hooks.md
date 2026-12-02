---
"@reactive-agents/reasoning": minor
---

Kernel hooks for switching one mechanism off and for reproducible forked runs. Defaults are unchanged.

- `HarnessConfig.disabledGuards` (`.withHarness({ disabledGuards: ["repetition_guard"] })`): switches off named act-time tool-call guards. Each guard is named by the id it reports in its `guard-fired` event (`GUARD_IDS`: `write_before_read_guard`, `blocked_guard`, `available_tool_guard`, `duplicate_guard`, `side_effect_guard`, `repetition_guard`, `meta_tool_dedup_guard`, `unconsumed_evidence_guard`). A disabled guard never refuses a call. The tool policy gate (allowed and forbidden tools) is not a guard and stays on. Unknown ids are ignored and listed as `ignoredGuardIds` on the resolved harness. This is meant for measurement, not production.
- `StallPolicy.stallThreshold` (`.withStallPolicy({ stallThreshold: 4 })`): an explicit stall threshold that applies whether or not a reactive controller is present. Unset, the kernel keeps today's values: 4 with a controller, 2 without, and the scaled values under the long-horizon profile. `stallThresholdInForce()` returns the value a run uses; `resolveHorizonProfile()` is now exported for its long-horizon input.
- Environment block: a `.withEnvironment()` field named `Date`, `Time`, `Timezone` or `Platform` now sets that built-in line's value in place, so a replayed or forked run can show the recorded date. Before, the field was added as a second line. A `Time` field under the default date precision still lists at the end, as before.
