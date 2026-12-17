---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-17
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** speak the ratified ontology ([[2026-12-01-reactive-agents-ontology]]): harness, kernel, kernel capability (not "phase"), lifecycle phase, run > pass > iteration, exit gate.

---

## 2026-12-17 — v0.22.0 shipped

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, cut from `dev` at `d2b90b279`). Release notes: `CHANGELOG.md`, `apps/docs/src/content/docs/guides/whats-new.mdx` (v0.21 archived in `guides/whats-new/v0-21.mdx`).
- **v0.22.0 carried:**
  - **BREAKING:** provider SDKs (incl. `ollama`) and OpenTelemetry as optional peers (slim install, #310; about 93 MB vs 212 MB); MCP SDK v1 → v2 (#347); fail-closed approvals and hooks (#332). Migration table: `CHANGELOG.md` v0.22.0.
  - AI SDK 6, MCP v2 servers and client, `withProviderFallback`, `NO_REPLY` silent completions, four `RunLedger` eval dimensions with BYO `rax eval gate`, OpenTelemetry GenAI attributes.
  - Resource meter + `thinHarness()` (#354): opt-in, **failed the Lift Rule** (underpowered, inconclusive, ledger entry 93). Reliability matrix: `claude-sonnet-4-6` and `gpt-4o-mini` unmeasured, #316 partial.
  - #370 Anthropic cache breakpoint and `LLMOutputBudgetExhaustedError` (Haiku evidence n=1); #366 `find` key collision (outside contributor dhyabi2); strict ledger load (#361).
  - Open on purpose: A2A v1 (#368, Arc 3), #371, #342, #335, #313, #288; #213 batches 3 and 4.
- **Docs:** freshness gate allowance stays 4 minors: success golden run recaptured on v0.22.0, failed variant still v0.18.0 (no honest reproducible failure; owner picks the design, #376).
- **Debt ratchet:** wither census at 88 (61 proven, 22 unobservable-deterministic, 5 infra); none added since batch 2. Next: batches 3 and 4.
- **Release hygiene:** after a tag, sync `VERSION`, `CHANGELOG.md` and the consumed changesets from `main` back to `dev`, or the next release re-lists them. Workspace `package.json` versions stay at the last release by design.

## Open (carried from 2026-12-01; re-check before acting)

- Unify the tier-less tool-disclosure default (kernel-direct gets `discover`, runtime gets `auto`); export tools `expandHome` (runtime copies it); gate rationale wording.
- Pending ablations for default changes: run `bun run gate:check` before pushing a default.
- Owner-gated: a third-party benchmark score; pre-registered follow-up to the v0.20 local-model proof.

## Standing traps

- **Stale dist:** `bun rax cortex` loads `apps/cortex/dist`; run `bun run build:apps` or use dev mode.
- **Build order:** channels type-checks against gateway's built output.
- **`packages/reasoning` exports `dist`:** rebuild after `src` edits.
- **Sources:** `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md`, `wiki/Architecture/DEBT-REGISTER.md`, `AGENTS.md`, `.agents/MEMORY.md`.

## Earlier

- 2026-12-01: tool-schema allocator A/B (opt-in), real-time run control. Older: `wiki/Log.md`.
