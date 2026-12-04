---
"@reactive-agents/runtime": patch
---

The runtime result boundary reuses the kernel's stamped terminal verdict (`extensions.kernelVerdict`) when the shipped output hashes to the verified one, instead of recomputing it from a step ledger that lacks the scratchpad. A run the kernel verified is no longer republished as `verified: false` on an advisory warn. A sanitized output or a non-kernel path is still recomputed, and `VerifierVerdictEmitted` now carries `severity` (and per-check severity) in both paths. `success`, the receipt cap on `reject`, and every gate are unchanged.
