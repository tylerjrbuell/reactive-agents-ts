---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-21
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** speak the ratified ontology ([[2026-12-01-reactive-agents-ontology]]): harness, kernel, kernel capability (not "phase"), lifecycle phase, run > pass > iteration, exit gate.

---

## 2026-12-21 — v0.22.0 shipped + post-v0.22.0 `dev` (Trains 4–8)

- **Released:** v0.20.0 (2026-12-03), v0.20.1 (2026-12-05), v0.21.0 (2026-12-11), v0.22.0 (2026-12-17, cut from `dev` at `d2b90b279`). Notes: `CHANGELOG.md`, `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **Post-v0.22.0 on `dev` (141 commits, 29 pending changesets):**
  - **Kernel & Phase 7A (Train 6):** Step 2 closed end-to-end (`#397`/`#401`/`#407`); `BackgroundWork` join on `dispose()` (`#386`); `RunEnvelope` defaults + `direct.ts` collapsed (`#439`); `plan-execute`/`blueprint` unified (`#443`); RI observer + `RunScope` budget (`#446`); `compileHarnessPlan` + `code-action` via `executeToolAndObserve` (`#448`); Bedrock + `cacheSystemPrompt` (`#377`/`#393`, `#453`); `input-prefetch` path fixes (`#380`/`#396`).
  - **Arc 2 & Train 5:** fail-closed `ToolPolicyGate` in `ToolService.execute` + `.withPolicy()` (`#417`, `#419`, `#438`); P2 `SkillGuard` wired (`#414`, `#441`); `CustomDetector` & `checkOutput` ablation (`#459`); `withDurableRuns` validation (`#449`); H3 seed rotation + `BTpS` (`#447`); P3 memory-flush cost tracking (`#442`).
  - **Train 4 & 4.2 (Persistent Bot + Cortex):** `BotHome` compiler, `WorkItem`/`DecisionGate`/`StimulusPipeline`/`WaitService`/`WakeupBoundary`/`BotLifecycleHooks`/`BotSendService` (`#420`–`#425`); `Gateway`→`StimulusPipeline` (`#429`); `wait`/`ask_owner`/`bot_send` tools (`#433`); `rax bot`/`trigger simulate` (`#430`, `#434`); Cortex 3-pane workbench, Bot Home Chat, Autonomics, Orchestrator/Team tab (`#470`).
  - **Trains 7–8 (C5, Arc 3, A2A v1.0):** canonical Tier Profiles (`#450`), `Artifact` + C5 `RunAssessment` (`#454`), canonical `AgentConfig` compiler + light runtime (`#456`), C5-safe governed delegation (`#457`, `#463`), governed fleet teamwork (`#473`), A2A v1.0 alignment (`#368`, `#474`).
  - **Truth & Benchmarks:** P1 learning-evidence split (`#403`), `rax-diagnose dossier` (`#398`), local reliability matrix refreshed + 30-task BFCL v4 local receipt (`#316`, `#458`), `09-UNIFIED-PROGRAM` v2 amendments (`#428`), golden runs recaptured on v0.22.0 (`#388`/`#400`).
- **Debt ratchet:** wither census 89 (62 proven, 22 unobservable-deterministic [3 live + 19 silent: 8 batch 3 + 11 batch 4], 5 infra); `+1` proven `.withPolicy()` (`#419`).
- **Release hygiene:** after a tag, sync `VERSION`, `CHANGELOG.md` and consumed changesets from `main` back to `dev`. Workspace `package.json` versions stay at last release by design.

## Open (carried from 2026-12-01; re-check before acting)

- Unify the tier-less tool-disclosure default (kernel-direct gets `discover`, runtime gets `auto`); export tools `expandHome` (runtime copies it); gate rationale wording.
- Pending ablations for default changes: run `bun run gate:check` before pushing a default.
- Owner-gated: `τ-bench` multi-turn benchmark score (BFCL v4 30-task local receipt landed `#458`); pre-registered follow-up to the v0.20 local-model proof; Postgres `RunStore` (`#313`); semver window (`#288`).

## Standing traps

- **Stale dist:** `bun rax cortex` loads `apps/cortex/dist`; run `bun run build:apps` or use dev mode.
- **Build order:** channels type-checks against gateway's built output.
- **`packages/reasoning` exports `dist`:** rebuild after `src` edits.
- **Sources:** `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md`, `wiki/Architecture/DEBT-REGISTER.md`, `AGENTS.md`, `.agents/MEMORY.md`.

## Earlier

- 2026-12-01: tool-schema allocator A/B (opt-in), real-time run control. Older: `wiki/Log.md`.
