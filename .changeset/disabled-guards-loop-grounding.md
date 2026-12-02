---
"@reactive-agents/reasoning": patch
---

`withHarness({ disabledGuards })` accepts two more ids, for measurement (switching one mechanism off in an A/B or forked run): `loop_guidance` and `grounding_redirect`. With `loop_guidance` off, a loop detection still counts toward the loop budget, so the run stops at the same point; only the loop warning is not sent to the model. With `grounding_redirect` off, the exit gate's one-shot redirect of an answer that no successful tool call supports does not fire, and the rest of the exit decision runs unchanged. Both ids appear in `GUARD_IDS` and in the run-started record's `disabledGuards`. Defaults are unchanged.
