---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-21
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** [[2026-12-01-reactive-agents-ontology]] (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate).

---

## 2026-12-21 — v0.22.0 shipped + post-v0.22.0 `dev` (Trains 4–8)

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, `d2b90b279`). Notes: `CHANGELOG.md`, `guides/whats-new.mdx`.
- **Post-v0.22.0 on `dev` (148 commits, 29 changesets at `de56a7b01`):**
  - **Kernel & Phase 7A (Train 6):** Step 2 closed (`#397`/`#401`/`#407`); `BackgroundWork` join (`#386`); `RunEnvelope` + `direct.ts` collapsed (`#439`); `plan-execute`/`blueprint` unified (`#443`); RI observer + `RunScope` budget (`#446`); `compileHarnessPlan` + `code-action` via `executeToolAndObserve` (`#448`); Bedrock + `cacheSystemPrompt` (`#377`/`#393`, `#453`); `input-prefetch` fixes (`#380`/`#396`).
  - **Arc 2 & Train 5:** `ToolPolicyGate` in `ToolService.execute` + `.withPolicy()` (`#417`, `#419`, `#438`); P2 `SkillGuard` (`#414`, `#441`); `CustomDetector`/`checkOutput` ablation (`#459`); `withDurableRuns` validation (`#449`); H3 seed rotation + `BTpS` (`#447`); P3 memory-flush cost (`#442`).
  - **Train 4 & 4.2 (Bot + Cortex):** `BotHome`, `WorkItem`/`DecisionGate`/`StimulusPipeline`/`WaitService`/`WakeupBoundary`/`BotLifecycleHooks`/`BotSendService` (`#420`–`#425`); `Gateway`→`StimulusPipeline` (`#429`); `wait`/`ask_owner`/`bot_send` (`#433`); `rax bot`/`trigger simulate` (`#430`, `#434`); Cortex 3-pane workbench, Bot Home Chat, Autonomics, Team tab (`#470`).
  - **Trains 7–8:** Tier Profiles (`#450`), `Artifact` + C5 `RunAssessment` (`#454`), `AgentConfig` compiler (`#456`), governed delegation/fleet (`#457`, `#463`, `#473`), A2A v1.0 (`#368`, `#474`).
  - **Truth & Benchmarks:** P1 split (`#403`), `rax-diagnose dossier` (`#398`), local reliability matrix + 30-task BFCL v4 receipt (`#316`, `#458`), `09` v2/Item 190 amendments (`#428`, [[2026-12-21-differentiators-polish-and-trains-4-8-closure]]), golden runs recaptured (`#388`/`#400`).
- **Next (ratified Item 190, `09` §7.1):** Wave 1 differentiator root fixes (`cost`, `observability`, `memory`, `verification`, `reactive-intelligence`, C4 `eval`↔Cortex) → Wave 2 live Orchestrator delegation (Item 185), Cortex surfacing, `chat-session-service.ts` breakup + Ollama smoke (Item 186) → Wave 3 thin Cortex MCP facade (Item 187) + `v0.23.0` cut (Item 188).
- **Debt ratchet:** wither census 89 (62 proven, 22 unobservable-deterministic [3 live + 19 silent], 5 infra); `+1` proven `.withPolicy()` (`#419`).
- **Release hygiene:** after tag, sync `VERSION`, `CHANGELOG.md`, and consumed changesets from `main` to `dev`.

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
