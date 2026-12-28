---
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Clarify relative-first workspace/scratch path guidance and repair-not-refuse error hints in file tools, add symlink-safe root canonicalization and `<tmpdir>/rax-scratch` shell-path-guard parity, surface additive `resolvedPath` on `file-write`, and move Cortex's default unattached session scratch directory to `<realpath(os.tmpdir())>/rax-scratch/<safeId>` with lazy resume re-creation and non-fatal startup stale pruning.
