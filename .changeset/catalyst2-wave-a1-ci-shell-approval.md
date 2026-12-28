---
"@reactive-agents/cli": patch
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
---

Catalyst 2.0 Wave A-1: lazy-boot CLI dispatch, shell path/Docker exit fixes, and validate-before-approval gating.

- **`@reactive-agents/cli`**: Lazily import heavy command modules on dispatch in `apps/cli/src/index.ts`, speeding up lightweight invocations (`rax --help`, `rax --version`, `rax keys`, etc.) while keeping help output and exit codes unchanged.
- **`@reactive-agents/tools`**: Guard option `=` values in `pathCandidateTokens` so flags like `--base=refs/heads/main` no longer trigger false-positive out-of-sandbox absolute-path denials while real out-of-sandbox paths remain blocked; unify Docker non-zero exit handling in `shell-execution.ts` to report `executed: true` matching host execution.
- **`@reactive-agents/reasoning`**: Validate tool arguments via `validateToolInput` before `decideCallApproval` / `ToolPolicyGate` so empty `{}` or schema-invalid calls return a concise 1-line validation refusal instead of pausing or denying at the approval gate, while preserving Safe Floor and policy approval enforcement for valid calls.
