---
"@reactive-agents/runtime": patch
---

Continuation passes now keep the run's `Environment:` block. `.withCustomTermination()`, `.withMinIterations()`, `.withVerificationStep({ mode: "reflect" })` revisions and `.withOutputValidator()` retries re-run reasoning. Before, those re-runs dropped `.withEnvironment()` keys and the `.withTools({ workspaceContext: true })` workspace facts. Now they send the same environment context as the first pass.
