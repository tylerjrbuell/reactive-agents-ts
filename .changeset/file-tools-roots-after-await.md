---
"@reactive-agents/tools": patch
---

File tools now use the run's roots on every path they check. Before, `list-directory` in an agent run never returned `additionalRoots`, and `file-read`'s retry for a path that repeats the end of the working root resolved against the process directory. Both read the roots after an await, where the run's values were no longer visible. Each file tool (`file-read`, `file-write`, `file-edit`, `list-directory`, `grep`) now reads the working root and the additional roots once, when the call starts. The `file-write` and `file-edit` descriptions now say the returned path is under the working root or an additional root.
