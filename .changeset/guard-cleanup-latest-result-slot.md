---
"@reactive-agents/reasoning": patch
---

A refused tool call no longer takes the model's "latest result" slot. When the tool gate or an act-time guard refused a call in the same round as a real tool call, the refusal became the latest result, and the real result (for example a file the model just read) got the smaller budget for older results and was cut. Now the last result whose call ran keeps the full latest-result budget. A duplicate-guard replay still counts as a real result, since it returns the earlier data.

Removed two act-time guards that never fired in recorded runs: `meta_tool_dedup_guard` and `unconsumed_evidence_guard`. The meta-tool repeat count grew only on brief, pulse and todo calls the kernel answers before the guard chain runs (and reset whenever a call ran), and the kernel handles `final-answer` at the exit gate before the chain, so neither guard could see the calls it checked. The exit gate still shows unread stored evidence before an answer is accepted. Both ids are gone from `GUARD_IDS`; `withHarness({ disabledGuards: [...] })` with either id now ignores it and records it in `ignoredGuardIds`.
