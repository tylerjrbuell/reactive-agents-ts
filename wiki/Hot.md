---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-25
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** [[2026-12-01-reactive-agents-ontology]] (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate).

---

## 2026-12-25 — v0.24.0 docs pass 2 (through PR #645, `f2d865969`); release held

- **On `dev` since #631:** one Cortex defaults resolver (`#633`), webhook Reflexes signed by default (`#636`), flooding background output no longer starves the server (`#637`), answer flag (`#638`), Inspector Tool surface tab + `foldToolSurface` (`#639`), grounding ablation: stays opt-in, underpowered (`#640`), sub-agents use the parent's approval judge (`#642`), continued/forked paused runs answerable (`#643`, `#645`).
- **Open:** `#611`, `#613`, `#614`, `#621`, `#632`, `#641`, `#644`, `#646`.

## 2026-12-24 — v0.24.0 pre-release gate on `dev` (through PR #631, `fa743a8a7`)

- **On `dev`, unreleased:** approval postures + `answer-for-me`, shell classifier + `coding` toolset, Cortex `/api/ops` + `rax cortex` client + Offer Cards, `rax reflex`, narrow-only fleet delegation, lazy MCP one-call connect (`#597`/`#600`), Anthropic `defer_loading` (adapter only), pluggable run/budget stores, opt-in Markdown memory sync (`#591`), observation masking/spillover, model escalation (`#598`), `<server>/*` allow-list, shell result contract, background shell in Cortex, stricter claim checks (`#606`–`#627`), per-backend judge deadline (`#629`), sub-agent approvals (`#631`). `postToolVerify` removed (`#596`). Notes: `guides/whats-new.mdx`, `.changeset/`.
- **Before tag:** merge `main` → `dev` (v0.23.0 release sync missing on `dev`; conflict in `apps/cortex/package.json`, owner approval first); the 36 changesets consumed by v0.23.0 are still on `dev` until that merge; rerun CI + release rehearsal. Issue `#628` still open; `#631` references it.
- **Follow-ups:** no builder option or docs page for `markdownSync`; nothing sets `deferLoading` yet.

## 2026-12-22 — v0.23.0 tagged (`bf85b1a2d`, 2026-12-21); release notes stamped after the tag

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, `d2b90b279`), v0.23.0 (2026-12-21, `bf85b1a2d`). Notes: `CHANGELOG.md`, `guides/whats-new.mdx`.
- **Merged on `origin/dev` through PR #505 (`4b952f775`):**
  - Trains 4.2–8 foundations, differentiator root fixes, Cortex autonomics/steering/background processes, external Cortex MCP facade, harness efficiency (`#503`). Detail: `guides/whats-new/v0-23.mdx`.
- **Next after v0.24.0:** Arc 4 Validated Flywheel (Phase 7B behind P1 `#403` + P2 `#414`).
- **Debt ratchet:** wither census 89 (62 proven, 22 unobservable-deterministic [3 live + 19 silent], 5 infra); `+1` proven `.withPolicy()` (`#419`).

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
