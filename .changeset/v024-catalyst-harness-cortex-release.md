---
"reactive-agents": minor
"@reactive-agents/runtime": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/tools": minor
"@reactive-agents/trace": minor
"@reactive-agents/cortex": minor
"@reactive-agents/cli": minor
---

**v0.24.0 Release Highlights — Catalyst Harness, Cortex Workbench, TrustGrant Policy, `rax diagnose lint`, and 8-Family Local-Model Matrix:**

- **Catalyst Harness & KV-cache efficiency:** unified Catalyst Harness naming across docs and runtime, byte-stable request prefixes for prompt-cache reuse, progressive skill disclosure with Turn-0 catalog caps, lossless meta-tool schema slimming, and retired default LLM observation extraction.
- **Cortex Workbench:** persistent Autonomics and composable Reflexes (with `rax reflex scaffold`/`validate` and signed-by-default webhook Reflexes with replay protection), One Log durable history (`session_entries` + `session_heads` with rewind markers), live steering, 3-state Check receipts, truthful live phase pills, and the Chat Inspector Tool Surface tab.
- **TrustGrant policy boundary & classified shell:** five approval postures (`read-only`, `require-approval`, `edits-only`, `auto`, opt-in `answer-for-me`), SQLite-backed scoped `TrustGrant`s, one-time workspace trust prompt, `rax policy check` / `rax trust` CLI parity, `classifyShellCommand` (`read`, `write`, `destructive`, `unknown`), quote-aware blocklist, symlink confinement, and `builtins: "coding"`.
- **`rax diagnose lint`:** 14 zero-token trace invariant rules (`lintTraceEvents`, `lintTraceFile`, `clusterTraceLintResults`) plus a Tier A replay corpus for fast regression checks.
- **Dated 8-family local-model empirical reliability matrix:** updated `guides/model-reliability-matrix` and `guides/local-models` with measured pass rates across 8 local model families and improved `@reactive-agents/docs-mcp` search ranking.
