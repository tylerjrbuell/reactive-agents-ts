---
"@reactive-agents/core": minor
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Wave A (S1–S3) of Unified Scoped `TrustGrant` & Anti-Spam Approval UX (Item 341) and Auto-Mode `spawn-agent` / `spawn-agents` Default Enablement (Item 344):

- Add `TrustGrant`, strict parse-time `TrustTarget` validation (`mcp`, `shell`, `path`, `tool` rejecting bare interpreters, launchers, mid-command wildcards, and unanchored wildcards), symlink-safe `workspaceRoot` path normalization, `TrustGrantStore` Effect-TS service, `MCPTrustMode`, `PauseReasonKind`, `PendingApprovalBatch`, `TrustGrantApprovalPayload`, and additive `TrustReceipt.trustGrants` provenance in `@reactive-agents/core`.
- Integrate the 7-step precedence lattice (`Safe Floor > Explicit Deny > Explicit Ask > Active Allow (TrustGrant) > Posture Default > answer-for-me Judge > Human DecisionGate`), dynamic `shell:*` argv-boundary grant matching via `ShellCommandEffectGrants`, MCP `annotationsHash` rug-pull protection, TTL/`maxCalls`/`maxCost` grant exhaustion (`grant-expired`), and `auto`/`answer-for-me` posture allow defaults for `spawn-agent` / `spawn-agents` (excluded under `read-only`) in `@reactive-agents/tools`.
- Add `grant-created` / `grant-matched` / `grant-expired` / `grant-revoked` `RunLedger` entries, turn-level `PendingApprovalBatch` coalescing in `gateDetachRound`, and atomic `grant` persistence + held-call re-evaluation on resume in `@reactive-agents/reasoning`.
- Wire `TrustGrantStore`, `MCPServerConfig.trustMode`, monotonic `child <= parent` `TrustGrant` and posture narrowing in `sub-agent-executor`, `auto`-mode default dynamic sub-agent enablement, `HumanGateAnswer.grant` / durable `approveRun` grant & batch options, `TrustReceipt.trustGrants` derivation, and pause-safe background sub-agent fiber retention across parent approval/interaction pauses in `@reactive-agents/runtime` and `reactive-agents`.
