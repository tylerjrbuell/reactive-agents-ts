---
"@reactive-agents/tools": patch
---

Fix three shell-governance and classifier wiring gaps from Execution Convergence Stage 3b:
- Exempt inline-eval shell commands (`python3 -c`, `node -e`, `bun -e`) from `safe-floor:shell-inline-eval` only when every inline-eval segment is statically proven read-only by `classifyInlineReadScript` and the command is neither `destructive` nor `unknown` (unsafe inline scripts and mixed compound commands remain blocked with `suggestedGrants: []`).
- Treat standalone bash control-flow keyword segments (`do`, `then`, `else`, `fi`, `done`, `esac`) in multiline/compound scripts as harmless syntax delimiters rather than `empty-segment` (`unknown`), while inner body commands continue to determine the worst-case effect.
- Include `"sleep"` in `DEFAULT_ALLOWED_COMMANDS` while enforcing bounded `sleep <= 10s` by default (preserving explicit `additionalCommands: ["sleep"]` opt-in for unbounded sleep).
