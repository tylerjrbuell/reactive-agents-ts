---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-21
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** [[2026-12-01-reactive-agents-ontology]] (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate).

---

## 2026-12-22 — v0.23.0 tagged (`bf85b1a2d`, 2026-12-21); release notes stamped after the tag

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, `d2b90b279`), v0.23.0 (2026-12-21, `bf85b1a2d`). Notes: `CHANGELOG.md`, `guides/whats-new.mdx`.
- **Merged on `origin/dev` through PR #505 (`4b952f775`):**
  - **Trains 4.2–8 foundations:** `ToolPolicyGate` + `.withPolicy()` (`#417`/`#419`/`#438`), `BackgroundWork` join (`#386`), `RunEnvelope` + `plan-execute`/`blueprint` + `compileHarnessPlan` (`#439`/`#443`/`#446`/`#448`), Bedrock + `cacheSystemPrompt` (`#377`/`#393`/`#453`), `BotHome`/`StimulusPipeline`/`WaitService` (`#420`–`#434`), Tier Profiles (`#450`), C5 `RunAssessment` (`#454`), `AgentConfig` compiler (`#456`), governed delegation/fleet (`#457`/`#463`/`#473`), A2A v1.0 (`#368`/`#474`), 30-task local BFCL v4 receipt (`#458`).
  - **Wave 1 Differentiator Root Fixes:** `cost` budget record/hydrate + cache tokens (`#478`), `observability` OTLP hardening + default redaction (`#479`), `memory` optional `vec0`/JS-cosine + Pinned Core + zero-token `tidyMemory` (`#480`/`#486`), `verification` honest error status + C5 projection (`#481`), `reactive-intelligence` Lift-Rule opt-in defaults (`#482`), unified `@reactive-agents/eval` ↔ Cortex `/api/evals` (`#484`/Item 210).
  - **Wave 2 Cortex Autonomics, Steering & Background Processes:** 2-entity **Autonomics & Reflexes** split with 2-column Studio (`#494`), zero-token gateway automation (`#487`), live MCP connector-to-trigger bridge (Item 207), first-class background processes (`#491`) + unified floating `Agents | Background processes` popover (`#496`), live user steering + subagent `/steer` & `/continue` continuity (`#497`/`#502`), live mid-run lazy MCP hydration (`#500`), harness auto-join + control-only `manage-agents` (`#489`/`#490`/`#495`), `BotRuntimeLive` unification (`#492`), `chat-session-service.ts` breakup + Ollama smoke (Item 186), visual QA polish (`#501`), deterministic scheduler/clock tests (`#498`/`#499`).
  - **Wave 3.1 External Cortex MCP Facade (`#493`):** opt-in `rax cortex --mcp` (`POST /mcp`, disabled by default, 11 read-only tools default, 9 write tools behind `--mcp-scopes read,write`, secret scrubbing).
  - **Wave 3.2 & Harness Efficiency (`#503`, `#505`):** Cortex showcase docs reframe, fresh populated screenshots, and `v0.23.0` truthfulness refresh (Item 188, `#505`); P0/P1 harness efficiency & correctness fixes (`#503`).
- **Next:** cut `v0.23.0` from `dev` → `main`, then Arc 4 Validated Flywheel (Phase 7B behind P1 `#403` + P2 `#414`).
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
