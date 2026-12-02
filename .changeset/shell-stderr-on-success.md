---
"@reactive-agents/reasoning": patch
---

The model now sees a shell command's stderr and exit code when the command succeeds. Before, a `shell-execute` result that exited 0 with some stdout showed only the stdout, so after a passing `bun test` (banner on stdout, results on stderr) the model saw only the banner and could not confirm the pass. When stderr is non-empty, the observation now holds stdout, a `[stderr]` section and `[exit code N]`, whatever the exit code. When stderr is empty, a non-zero exit adds `[exit code N]` after stdout so the model can tell the command failed; an exit-0 result with empty stderr is unchanged. The usual tool-result compression still bounds the text.
