---
"@reactive-agents/cortex": minor
"@reactive-agents/ui-core": minor
"@reactive-agents/svelte": minor
---

Wave B2 (Item 342) — Unified Effective-Policy Config Surfaces, 5-Tab Zero-Scroll Chat Session Config Modal & Context/Error UX Polish:

- Add single pure UI truth resolver `resolveEffectivePolicyView` (`apps/cortex/ui/src/lib/effective-policy.ts`) pinned by a server parity test across all 6 postures × 4 surfaces (`chat`, `desk`, `bot`, `global`) against `resolveToolPostureBundle`, `resolveEffectiveToolDisclosure`, `effectiveApprovalPolicy`, `resolveEnableTools`, and `deskGateParams`.
- Add 5 shared reusable policy components (`EffectivePolicyStrip`, `PostureControl`, `WorkspaceShellCard`, `ToolsCatalogPanel`, `TrustAndApprovalsPanel`) eliminating duplicate posture prose, yellow host-shell override warnings under `Auto`, misleading `N reachable` pills (replaced with `N active · M lazy`), inaccurate Lab lean-core copy, and `ChatQuickBar` `"explicit"` default drift.
- Replace the 16-section flat accordion in `ChatSessionList.svelte` with the 5-tab zero-scroll `ChatSessionConfigModal.svelte` (`General` | `Permissions & Shell` | `Tools & MCP` | `Model & Loop` | `Trust & Judge (N)` + `More ▾` overflow + persistent `EffectivePolicyStrip`), and unify Lab Builder, Saved Agents, Beacon Prompt Bar, Autonomics (`BotSettingsPanel`, `CreateAutonomicModal`), Global Settings, and `ChatQuickBar` onto the same shared components.
- Add pre-turn auto-compact by default (~78% of input budget `window - outputBudget`) with an expandable inline glass-box pill (`Compacted 24k → 8k · kept pinned tools, skills & facts`) and `Auto-compact` toggle in `Model & Loop`, pre-turn ≥70% compaction nudge chip (`Compact now` + `Compact & Retry`), single collapsed error card in `@reactive-agents/ui-core` / `@reactive-agents/svelte` / Cortex (eliminating duplicate stacked `Retry` cards while preserving `Already done`, `Retry`, `Compact & Retry`, and `Adjust`), and idle MCP schema LRU eviction keeping evicted servers 1-hop reloadable.
