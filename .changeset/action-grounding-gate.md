---
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
---

New opt-in harness switches `actionGrounding` and `verifyCommand` (default off; pending an ablation).

`actionGrounding: true` (`RA_ACTION_GROUNDING=1`): a run whose current turn asks for a change ("fix it", "rename X to Y", "add f() to src/a.ts") and whose tool ledger shows no successful action call no longer reports success. The same applies to a run whose answer claims a change when every action call failed. The run ends `failed` with empty output, and `result.error` names the reason. The verdict is computed from the ledger, with no LLM call. Read-only tools (`file-read`, `list-directory`, `grep`, `web-search`, `http-get`) and harness meta-tools do not count as actions.

`verifyCommand: "bun test"` (`RA_VERIFY_COMMAND`): after a run that made at least one successful action call, the terminal gate runs the command through the registered `shell-execute` tool, with the same allowlist and sandbox. A non-zero exit fails the run, and the output tail becomes the reason. A command that cannot run (no shell tool, refused) is recorded as a warning and leaves the outcome unchanged.

Both write one `action_grounding` guard-fired record per judged run, and the terminal outcome's authority is `action-grounding` when the gate decides. Set them with `.withHarness({ actionGrounding: true, verifyCommand: "bun test" })` or under `reasoning.harness` in an agent config. The run's recorded config notes whether each was on; the verify command's text is not recorded in traces.
