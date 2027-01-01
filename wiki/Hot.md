---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2027-01-01
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** [[2026-12-01-reactive-agents-ontology]] (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate).

---

## 2027-01-01 — v0.24.0 QA gate & release readiness (origin/dev through PR #765, `c7d173962`)

- **Landed on `dev` since #688 (#689–#765):** Catalyst Harness naming & KV-cache prefix stability, progressive skill disclosure, lossless meta-tool schema slimming, retired default LLM observation extraction, single exit-gate terminal authority, escape-tolerant `recall` + JSON filter/aggregate (`#701`–`#756`); One Log durable history (`session_entries` + `session_heads` cutover, rewind markers, 3-state Check receipts, truthful live phase pills, `#724`–`#730`); `rax diagnose lint` (14 zero-token trace invariant rules, `#747`); shell governance & symlink confinement (`#717`, `#755`–`#760`); dated 8-family local-model empirical reliability matrix (`#761`); v0.24.0 release prep (`#764`); and live-trace P0 fixes (`#765`: MCP hydration/surface, chat badge scoping, lightweight title gen, thinking-runaway retry, shell pipeline error detection).
- **Release readiness:** `origin/main` (`5c07ff00b`) is an ancestor of `origin/dev` (`c7d173962`); `VERSION=0.23.0`, 37 public packages (0 drift), 121 changesets (~83 KB, under GitHub's 125 KB limit); `whats-new.mdx`, `ROADMAP.md`, and offline smoke fixtures synced through `#765`.
- **Still open (`whats-new.mdx` / `DEBT-REGISTER`):** `#613`, `#614`, `#641`; no builder option for `markdownSync`, nothing sets `deferLoading` yet.

## 2026-12-28 — Weekly docs & debt audit (origin/dev through PR #688, `e46065df1`)

- **Landed on `dev` (#646–#688):** Wave 1–4 security/durability/workspace-trust/Tool Surface (`#674`–`#676`), durable `ChatSession` continuation (`#677`, closes `#611`), `TrustGrant` Waves A–C (`#665`–`#669`) + compound shell trust UX (`#681`), productive shell classification (`#659`, `#661`), Turn-0 delegation surfacing (`#679`, `#685`), HIL R1–R4D (`#680`, `#682`–`#686`), QA R6–R11 (`#660`–`#688`).
- **Catalyst Final 120-cell H3 gate (`#687`, ledger `#100`):** `NO-CHANGE` (`status: "rejected"`; accuracy `-1.8pp` within noise, mean tokens `-13.4%`, 180s timeouts `4→1`).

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
