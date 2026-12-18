---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-18
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** speak the ratified ontology ([[2026-12-01-reactive-agents-ontology]]): harness, kernel, kernel capability (not "phase"), lifecycle phase, run > pass > iteration, exit gate.

---

## 2026-12-18 — v0.22.0 shipped + post-v0.22.0 `dev`

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, cut from `dev` at `d2b90b279`). Notes: `CHANGELOG.md`, `apps/docs/src/content/docs/guides/whats-new.mdx` (v0.21 in `v0-21.mdx`).
- **v0.22.0 carried:**
  - **BREAKING:** provider SDKs (incl. `ollama`) and OpenTelemetry as optional peers (#310; ~93 MB vs 212 MB); MCP SDK v1 → v2 (#347); fail-closed approvals and hooks (#332). Migration table: `CHANGELOG.md` v0.22.0.
  - AI SDK 6, MCP v2, `withProviderFallback`, `NO_REPLY` silent completions, four `RunLedger` eval dimensions + BYO `rax eval gate`, OTel GenAI attributes.
  - Resource meter + `thinHarness()` (#354): opt-in, **failed the Lift Rule** (inconclusive, ledger 93). Reliability matrix: `claude-sonnet-4-6` and `gpt-4o-mini` unmeasured (#316 partial).
  - #370 Anthropic cache breakpoint + `LLMOutputBudgetExhaustedError` (Haiku n=1); #366 `find` key collision (dhyabi2); strict ledger load (#361).
  - Open on purpose: A2A v1 (#368, Arc 3), #316, #335, #313, #288; #213 batch 2 closed, batches 3–4 (19 silent withers: 8 + 11) remain.
- **Post-v0.22.0 on `dev` (Dec 17–18):** background-work join on `dispose()` (#386/#382); A2A `tasks/cancel` (#397/#383); stream-owned producer Step 2 S2 (#401); `rax-diagnose dossier` (#398); Bedrock + `cacheSystemPrompt` (#377/#393, closed #371); `input-prefetch` path/hyphen fixes (#380/#396, closed #342); `context.harnessTail` (#381); `effect ^3.15.0` (#389); `09-UNIFIED-PROGRAM` refresh (#392); price snapshot (#395); `crypto-price` Nano/blank-currency fixes (#373/#390); open PR #402 CI build job.
- **Docs:** both home-page golden runs recaptured live on v0.22.0 (PR #388/#400; failed run is a labelled staged failure with an always-erroring tool); `MAX_MINORS_BEHIND` back to 2 (#376/#325 closed).
- **Debt ratchet:** wither census 88 (61 proven, 22 unobservable-deterministic [3 live + 19 silent: 8 batch 3 + 11 batch 4], 5 infra); none added since batch 2.
- **Release hygiene:** after a tag, sync `VERSION`, `CHANGELOG.md` and consumed changesets from `main` back to `dev`. Workspace `package.json` versions stay at last release by design.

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
