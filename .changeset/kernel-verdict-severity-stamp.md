---
"@reactive-agents/reasoning": patch
---

The kernel's terminal verifier verdict now carries its worst check severity (on the event and on each check), so a warn-only failure reads as verified with warnings, never gated. The kernel also stamps the terminal verdict on the run result (`metadata.extensions.kernelVerdict`, with the sha256 of the verified output; read it with `kernelVerdictOf`), so the runtime boundary can reuse it instead of re-verifying with a lossy evidence corpus. No gating change.
