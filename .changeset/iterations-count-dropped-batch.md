---
"@reactive-agents/runtime": patch
---

A run's `metadata.iterations` now counts the final model call whose tool batch was dropped (the kernel's `pending_batch` rule), so it equals the number of model calls. A run with 10 model calls no longer reports 9 iterations.
