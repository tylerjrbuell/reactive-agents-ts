---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-16
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** speak the ratified ontology ([[2026-12-01-reactive-agents-ontology]]): harness, kernel, kernel capability (not "phase"), lifecycle phase, run > pass > iteration, exit gate.

---

## 2026-12-15 — v0.21.0 shipped; `dev` is ahead

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11, tag on `main`, npm latest). Release notes: `CHANGELOG.md`, `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **v0.21.0 carried:** Bedrock provider, AI SDK bridge (`LanguageModelV2`), opt-in strict cost ceiling, background sub-agents with `manage-agents`, steering on plan-execute, reflexion and tree-of-thought, proxy variables honoured, `file-read` numbered lines.
- **On `dev` since the tag (unreleased, pending changesets in `.changeset/`):**
  - `LanguageModelV3` (AI SDK 6) in the AI SDK bridge.
  - MCP server, docs MCP server and client moved to MCP v2.
  - `withProviderFallback` priority chain; `.withFallbacks(...)` unified on it.
  - `NO_REPLY` silent-completion protocol in gateway and channels.
  - Four `RunLedger` eval dimensions and BYO `rax eval gate`.
  - OpenTelemetry GenAI (`gen_ai.*`) attributes in `@reactive-agents/observe`.
  - **BREAKING:** provider SDKs (incl. `ollama`) and OpenTelemetry as optional peers (slim install, #310); MCP SDK v1 → v2 deps (#347). Migration table: `.changeset/0-breaking-upgrade-notes.md`.
  - Resource meter + `thinHarness()` (#354): opt-in, **failed the Lift Rule** (underpowered, booked inconclusive, ledger entry 93). Reliability matrix has a `claude-haiku-5-5` row (#360); `claude-sonnet-4-6` and `gpt-4o-mini` unmeasured, so #316 stays partial.
  - Improvement ledger loads strictly (#361); warden-coverage gate on PRs (#353); `iterateUntil` prototype removed (#333); wither batch 2 closed (#334), #213 stays open for batches 3 and 4. MCP v2 is half of #328; A2A v1 deferred to Arc 3.
  - Arc 2 boundary hardening: batch approval is atomic, policy and approval hooks fail closed, compaction defers while an approval is pending.
  - `manage-agents` guard no longer over-throttles; per-model reliability matrix in `packages/benchmarks`.
- **Debt ratchet:** wither census at 88 (61 proven, 22 unobservable-deterministic, 5 infra); no wither added since the 2026-12-12 batch-2 close. Next: batches 3 and 4 of the silent withers.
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

- 2026-12-01: tool-schema allocator A/B (opt-in), real-time run control, v0.20 held for release gates.
- 2026-11-12: security pass, Cortex UI, channel routing. 2026-11-05: Plan 9 Phase 1 closed. See `wiki/Log.md`.
