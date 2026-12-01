---
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

`rax-diagnose cause` and `attribute` now name more failed runs. A run paused for the user's approval or answer gets the new cause `paused` and counts as not failed. Before, it read `incomplete-trace` and counted as an unattributed failure. A finished run the user stopped is `user-stop/stop-requested` (environment). An abstention after the shell command policy refused every real call is `tool-failure/policy-denied` (environment, probable). A plan-mode run that the give-up gate failed as an abstention is `plan-posture-veto/give-up-gate` (harness). A `low_delta_guard` stop after real work is `stall-after-work`. When an iteration cap or an early stop near it hands off and the gate then refuses the harness's synthesis, the cause is now `budget-cap`, not `verifier-reject`. A run shipped as success with `outcome.success=false` (a tolerated partial) is `success-with-warning/tolerated-partial`, not `none`. Over 1,094 recorded Cortex runs, unattributed failures fell from 86 to 16.
