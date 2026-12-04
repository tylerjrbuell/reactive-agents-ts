---
"@reactive-agents/runtime": patch
---

A run that pauses at an approval gate and resumes now reports the iterations its cap counted. The kernel's exit gate bounds a run by the larger of its iteration number and its model-call count, and a pass that pauses mid-iteration adds a model call without advancing the iteration number, so `metadata.iterations` could show 6 when the run stopped at its limit of 10 ("ran out of iteration budget" at "6 iterations"). A paused or resumed pass now counts its model calls, and a run that ends on its limit reports that limit.
