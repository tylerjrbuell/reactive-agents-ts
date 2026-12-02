---
"@reactive-agents/reasoning": patch
---

The exit gate no longer holds a finished run over a tool call that never ran. A call refused before execution (tool policy, call budget, approval, a tool not on the surface) or one the tool reports as not executed (for example shell input sent to `code-execute`) is no longer counted as owed work. A call that ran and failed is still owed. The model's own finished answer is now denied at most twice in a row with no tool call between: on the third repeat the gate stops refusing, the answer ships as `partial` with its `Unfinished:` list (never as success), and an `exit_gate_model_bound` guard event records the release. Observation results carry a new optional `notExecuted` field.
