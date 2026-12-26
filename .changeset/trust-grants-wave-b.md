---
"@reactive-agents/cortex": minor
"@reactive-agents/ui-core": minor
"@reactive-agents/svelte": minor
---

Wave B (S4–S5) of Unified Scoped `TrustGrant` & Anti-Spam Approval UX (Item 341) and Chat Subagent Popover Parity, Steerable Drill-In & Canonical Terminal State Sync (Item 344):

- Add SQLite `cortex_trust_grants` table, `cortex_mcp_cached_tools.annotations_json` migration, `makeSqliteTrustGrantStore` (`TrustGrantStore` service implementation with atomic usage counters, TTL expiry, `workspaceRoot` scoping, `annotationsHash` rug-pull checks, and upsert deduplication), `trust.list` / `trust.grant` / `trust.revoke` / `trust.check` `CortexOp`s (+ `/api/trust/*` endpoints), MCP `annotations_json` population into `buildToolCatalog`, optional `grant` + `batchItemDecisions` approval payloads on chat/run approve routes, and `auto`-posture `dynamicSubAgents` enablement in regular Chat sessions.
- Revamp Cortex approval cards (`CortexApprovalCard`, `ApprovalBatchList`, `ApprovalSplitActions`) and `@reactive-agents/ui-core` / `@reactive-agents/svelte` approval helpers with calm/amber/red effect hierarchy, plain-English `pauseReasonKind` callouts, grouped batch triage checklist, single 3-action footer (`Approve once ▾` split menu with scope/TTL presets and destructive guard, `Deny`, `Stop turn`, `Manage trust rules`), provenance badges (matched/expired+renew/rug-pull/judge rationale/child-origin), deletion of duplicate `ApprovalStopButton` / `onDismiss` controls, Settings > Trust Rules management panel, and 4-mode MCP `ServerDetail` `trustMode` selector.
- Unify the `● N running ⌄` → `Agents` popover across Autonomics and regular Chat (including background `spawn-agent` children and child-origin approval badges), add steerable `SubAgentSessionSheet` drill-in with Inspector drawer toggle, replace raw `spawn-agent` JSON rows with clickable status pills, align header/footer elapsed timers, and unify run terminal state across popover, Inspector header, and counters via `canonicalRunsStore`.
