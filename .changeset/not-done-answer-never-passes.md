---
"@reactive-agents/reasoning": patch
---

An answer that says the task is not done (for example "The task is not done: the sub-agent failed" or "Unable to finish. The delegated work never finished.") no longer ends a run as `success: true` with a passing verifier verdict. Such short status answers now end the run as an abstention (`success: false`), even if the run had called a tool earlier. Long reports that merely mention a failure as a finding are unaffected.
