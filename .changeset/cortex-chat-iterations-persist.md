---
"@reactive-agents/cortex": patch
---

A Cortex chat turn now keeps its iteration count after a reload. The count the run reported (or, for a stopped turn, the iterations it finished) is stored with the turn, so the footer reads the same as it did live. Older turns without a stored count still render, with no count shown.
