---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-28
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** [[2026-12-01-reactive-agents-ontology]] (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate).

---

## 2026-12-28 — Weekly docs & debt audit (origin/dev through PR #688, `e46065df1`); v0.24.0 unreleased

- **Landed on `dev` since #645:** Wave 1–4 security/durability/workspace-trust/Tool Surface (`#674`–`#676`), durable `ChatSession` continuation (`#677`, closes `#611`), `TrustGrant` Waves A–C (`#665`–`#669`) + compound shell trust UX (`#681`), productive shell classification & pre-act orientation (`#659`, `#661`), Turn-0 `spawn-agent`/`manage-agents`/`cortex` surfacing (`#679`), `spawn-agents` MCP auto-hydration (`#685`), HIL R1–R4D (`#680`, `#682`–`#686`: monotone tier caps, tokenized `recall`, KV-prefix stability, compact schemas, runaway-cascade break, `todoWrapUp` removed), QA R6–R11 (`#660`, `#662`, `#670`–`#673`, `#678`, `#688`).
- **Catalyst Final 120-cell H3 gate (`#687`, ledger `#100`):** `NO-CHANGE` (`status: "rejected"`; `harness:tool-call-dropped` `2→2`, `harness:answer-turn-tool-call` `0→2`, solved `71/120→64/120`, accuracy `-1.8pp` within noise, mean tokens `-13.4%`, 180s timeouts `4→1`, `observationMasking` 0/120 masked on local H3).
- **Still open (`whats-new.mdx` / `DEBT-REGISTER`):** `#613`, `#614`, `#641`; no builder option for `markdownSync`, nothing sets `deferLoading` yet; `v0.23.0` (`225952981`) is already an ancestor of `dev` (unreleased changesets remain on `dev` until v0.24.0 tag).

## 2026-12-24 — v0.24.0 pre-release gate on `dev` (through PR #631, `fa743a8a7`)

- **On `dev`, unreleased:** approval postures + `answer-for-me`, shell classifier + `coding` toolset, Cortex `/api/ops` + `rax cortex` + Offer Cards, `rax reflex`, narrow-only fleet delegation, lazy MCP one-call connect (`#597`/`#600`), Anthropic `defer_loading` (adapter only), pluggable run/budget stores, opt-in Markdown sync (`#591`), observation masking, model escalation (`#598`), `<server>/*` allow-list, background shell in Cortex, claim checks (`#606`–`#627`), per-backend judge deadline (`#629`), sub-agent approvals (`#631`). `postToolVerify` removed (`#596`).
- **Follow-ups:** no builder option or docs page for `markdownSync`; nothing sets `deferLoading` yet.

## 2026-12-22 — v0.23.0 tagged (`225952981`, through PR #512)

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, `d2b90b279`), v0.23.0 (2026-12-22, `225952981`). Notes: `CHANGELOG.md`, `guides/whats-new/v0-23.mdx`.
- **Next after v0.24.0:** Arc 4 Validated Flywheel (Phase 7B behind P1 `#403` + P2 `#414`).
- **Debt ratchet:** wither census 89 (62 proven, 22 unobservable-deterministic [3 live + 19 silent], 5 infra); string-errors `234`, instanceof `82`, file-size `25` baselined files.

## Open (re-check before acting)

- Unify tier-less tool-disclosure default (kernel-direct `discover` vs runtime `auto`); export tools `expandHome`; gate rationale wording.
- Run `bun run gate:check` before default changes.
- Owner-gated: `τ-bench` score; v0.20 local-model proof follow-up; Postgres `RunStore` (`#313`); semver window (`#288`).

## Standing traps

- **Stale dist:** `bun rax cortex` loads `apps/cortex/dist` (`bun run build:apps` first).
- **Build order:** channels builds against gateway `dist`; rebuild `packages/reasoning` after `src` edits.
- **Sources:** `09-UNIFIED-PROGRAM.md`, `DEBT-REGISTER.md`, `AGENTS.md`, `.agents/MEMORY.md`.

## Earlier

- 2026-12-01: tool-schema allocator A/B (opt-in), real-time run control. Older: `wiki/Log.md`.
