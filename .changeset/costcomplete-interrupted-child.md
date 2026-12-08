---
"@reactive-agents/runtime": patch
---

A run that still has a background child running when it settles now reports `metadata.costComplete: false`. That child is interrupted at run end and its spend never reaches the run, so the reported cost is a lower bound. Before, such a run left `costComplete` unset and looked fully priced.
