---
"@reactive-agents/tools": minor
"@reactive-agents/runtime": minor
---

Add the five canonical approval postures (`read-only`, `require-approval`, `edits-only`, `auto`, `answer-for-me`) as presets over `ToolPolicyConfig`: new `posture` / `postureOptions` fields, `resolvePosturePolicyConfig`, `narrowApprovalPosture` and `APPROVAL_POSTURES`. Explicit `rules`/`effects` always override the preset, and `ToolPolicyConfig.defaultAction` now accepts `"require-approval"`. Delegation policies carry an optional `posture`, and `narrowDelegationPolicy` narrows it monotonically so a child can never exceed its parent. No new builder withers; use `.withPolicy(...)`.
