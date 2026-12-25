---
"@reactive-agents/core": minor
"@reactive-agents/ui-core": minor
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Shell results have one shared form from the shell tool to the UI.

- core: new `ShellResult` type and `renderShellResult`.
- ui-core: new `parseShellResultText` reads that text back into stdout, stderr, note and exit code, and `clipToolResultText` shortens it without losing stderr or the exit code. `LoopCallInput` and `LoopAction` have an optional `exitCode`.
- reasoning: stderr is always marked, a timeout note is shown, an empty result reads "(no output)" with its exit code, and a long result keeps its stderr section and exit code.
- tools: `shell-execute` in Docker returns an empty `output` when the command printed nothing.
- cortex: stderr shows as its own collapsible section, a failed command shows its exit code, and long results keep both after a reload.
