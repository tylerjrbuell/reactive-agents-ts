---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

Trace `tool-call-end` events now carry the `ToolCallCompleted` outcome markers: `replaced`, `notExecuted`, `failureKind` and `initiator` (all optional; absent on older traces). New exports `replacedReasonOf(event)` and `isReplacedCall(event)` say whether a tool call was a replaced call (the harness answered it itself; the tool did not run). They read the `replaced` field first and fall back to the harness's notice text for older traces.

`rax-diagnose cause` and `attribute` no longer count replaced calls as tool failures: two duplicate-call notices in a row no longer read as `tool-failure/repeated-identical-call`, and a notice followed by a different success no longer reads as `wrong-tool-arg`. The `policy-denied` reading is unchanged.

`parseTrace` now loads `entropy-scored` lines recorded before 2026-09-14: `sourcesPresent` is derived from `sources`, and `confidence`, `trajectoryShape` and `modelTier` get the same defaults the trace writer uses when the field is absent. Before, those lines were skipped.
