---
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
---

The low-delta guard and the reactive-intelligence early stop near the iteration cap no longer end a run that is still producing evidence. Both now read one shared check: the run's new substantive evidence (the same count the progress arbiter keeps, so meta tools, harness replies and repeated identical calls do not count) in the current or the previous iteration. Two iterations are needed because both stops fire after the model thinks and before its tool calls run.

- `low_delta_guard`: a low-token pass no longer builds toward the early exit while the run is producing evidence. This used to happen only under the long-horizon profile or `REACTIVE_AGENTS_EVIDENCE_DELTA_RESET=1`; it is now the default on every path. A pass with no evidence in either iteration still counts, so a real stall still ends the run early. The env var now affects only the stall-deliverable reset.
- Near-cap early stop: it stands down when the previous iteration produced evidence, not only the current one.
- `ControllerEvalParams.progressedThisPass` is renamed to `evidenceProgress`. The near-cap stand-down trace metadata is now `standDown: "evidence-progress"`, and `RunAssessment` has a new `previousEvidenceDelta` field.
