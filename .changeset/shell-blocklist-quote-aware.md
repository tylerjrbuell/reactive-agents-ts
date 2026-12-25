---
"@reactive-agents/tools": patch
---

`shell-execute` reads commands more precisely. Quoted text and quoted heredoc bodies no longer trip the default block rules, an unquoted newline separates statements, and quoted heredocs are classified by their command line. Under `allowlistMode: "classifier"`, `$(...)` and safe variable assignments now go to approval gating instead of being refused. Loader and runtime override variables (such as `LD_*` and `NODE_OPTIONS`) are refused in every mode. Optional `workspaceRoots` and `readSafeCommands` on the shell run configuration feed the per-call effect.
