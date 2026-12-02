---
"@reactive-agents/tools": patch
---

File tools now tell the model about the extra directories granted with `.withTools({ additionalRoots })`. Before, every file tool said "absolute paths outside the working root are refused" even when a root was granted, so the model never tried the root and told the user the write was impossible.

- The `path` parameter of `file-read`, `file-write`, `file-edit`, `list-directory` and `grep` names each additional root and its access, for example `Additional roots (use an absolute path): /home/me/Desktop (read-write), /data/ref (read-only).` The text comes from the run's roots, so each agent sees its own. With no additional roots the descriptions are unchanged.
- `list-directory` returns `additionalRoots: [{ path, access }]` next to `root` when roots are granted, so the model can find them without guessing a path.
- Access is unchanged: this only describes what the path policy already allows. Refusals still name the allowed roots, and a write into a read-only root still says the root is read-only.
