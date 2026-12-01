---
"@reactive-agents/runtime": patch
---

A run that pauses at an approval gate or a pending question no longer records a failing runtime `verifier-verdict` (`action-success failed`). A pause has not ended, so the result-boundary verifier now declines it; the resumed run is verified when it ends. Trace readers no longer count waiting runs as failures.
