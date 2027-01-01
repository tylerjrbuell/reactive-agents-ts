---
"@reactive-agents/core": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/tools": minor
"@reactive-agents/runtime": minor
"@reactive-agents/trace": minor
"@reactive-agents/cli": minor
"@reactive-agents/llm-provider": patch
"@reactive-agents/reactive-intelligence": patch
---

Catalyst Harness reliability, KV-cache efficiency, and zero-token trace linting:

- **KV-cache stability & Turn-0 efficiency:** keep the request prefix byte-stable across iterations, slim meta-tool schemas losslessly, cap Turn-0 skill catalogs with progressive skill disclosure, defer `todo` meta-tools until needed, and retire default LLM observation extraction (capping Ollama utility thinking).
- **Single exit-gate & receipt honesty:** unify exit-gate and finalize-result terminal authority, emit honest `thinking_runaway` `terminatedBy` on 0-OK runaway retries with grammar-constrained recovery, propagate `policyRefused` checks, enforce uninspected-spill verifier honesty, and align 0-OK / action-required / prose-tool verdicts.
- **Recall, spillover & subagent ergonomics:** unify `recall` and `RunLedger` spillover with repair-not-refuse ergonomics, escape-tolerant `recall(key, query)` with exact/AND ranking, JSON filter/aggregate support, spill preview hints, monotone tier observation caps (`3000/6000/12000/20000`), structured chat history seeding, exact child-history replay, and subagent spawn deduplication, background caps, tool validation, and teardown.
- **Shell governance & MCP wire fidelity:** quote-aware shell blocklist, symlink confinement and git-ref path guards, validate-first approval gating, lossless MCP wire schemas, `load_mcp_server` enum hints, non-zero shell failure reporting, and bounded Docker availability probes.
- **Zero-token trace linter:** add `lintTraceEvents`, `lintTraceFile`, and `clusterTraceLintResults` in `@reactive-agents/trace` and `rax diagnose lint` in `@reactive-agents/cli` (14 invariant rules).
