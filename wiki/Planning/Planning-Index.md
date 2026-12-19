---
type: index
tags: [planning, index, implementation-plans]
updated: 2026-05-05
---

# Planning Index

**Single source of truth for all implementation plans.** This index covers plans from any AI agent (Claude Code, Cursor, Codex, Aider) and human-authored plans alike.

## 📍 Storage Convention

All plans live in: `wiki/Planning/Implementation-Plans/YYYY-MM-DD-<feature-name>.md`

**Naming pattern:**
- `YYYY-MM-DD-<feature-name>.md` for plans
- `YYYY-MM-DD-<feature-name>-design.md` for design docs that precede plans
- `YYYY-MM-DD-<feature-name>-debrief.md` goes to `wiki/Research/Debriefs/`

**Required frontmatter:**
```yaml
---
type: implementation-plan
status: active|completed|archived|deferred
created: YYYY-MM-DD
completed: YYYY-MM-DD or null
authored-by: <agent-or-human>
related: [[<related-plan-or-spec>]]
---
```

## 🚀 For superpowers:writing-plans skill users

The skill defaults to `docs/superpowers/plans/`. **OVERRIDE to `wiki/Planning/Implementation-Plans/`.** The legacy directory was eliminated in May 2026 consolidation.

---

## Active Plans

| Date | Plan | Status | Owner |
|------|------|--------|-------|
| 2026-12-19 | [[../Architecture/Design-Specs/2026-12-19-unified-program-v2-proposal|Unified Program refresh & strategic re-architecture proposal (09 amendment proposal: verified state post-v0.22.0, 62-file Strategy->Policy audit, Persistent Bot & Stimulus OS pillars, Safety-Guard/Learning/Token invariants, Trains 4.2→8 re-sequence)]] | 📝 PROPOSED (owner ratification): 9/11 §6 smells verified closed; 62-file/13,641-LOC strategies audit splits Phase 7A (ahead of Arc 3) from Phase 7B (Arc 4); surfaces Train 4.2 Gateway/CLI/Trace last-mile & P2 SkillGuard wiring first; 11 surgical edits ready for 09-UNIFIED-PROGRAM.md | Antigravity |
| 2026-12-18 | [[../Architecture/Design-Specs/2026-12-18-skill-write-retrieve-guard|Proposal P2 Spike: Skill Write/Retrieve Guard (zero-token learner-immutable ruleset, 52-skill fixture corpus, guard-fired Trace & rax diagnose design; unwired until post-Step-3)]] | 📝 DRAFT (P2 spike): 19 rules across 4 threat classes in `packages/memory/src/skill-guard/`, 28/28 unsafe caught (100%), 0/24 benign false-blocked (0%), p50 0.043 ms, zero tokens; unwired; <=2 follow-up PRs after Step 3 | Antigravity |
| 2026-12-17 | [[../Architecture/Design-Specs/2026-12-17-one-terminal-outcome|Step 2, one terminal outcome: run()/runStream()/receipt read the kernel's reconciled TerminalOutcome; stream producer owned by the stream; A2A tasks/cancel interrupts the run (09 §6.2, §6.3, #383)]] | 📝 PROPOSED: design only, 3 slices (S1 A2A cancel, S2 scoped producer, S3 outcome read); owner merges, slices start after | Claude |
| 2026-12-01 | [[../Architecture/Design-Specs/2026-12-01-agentic-ui-extraction|Agentic UI extraction: Cortex building blocks become ui-core view-models and packages/svelte components (composer, slash commands, run control, resume offers, cards, charts), themed by --ra-* variables, slots and registries]] | 📝 PROPOSED: three layers, svelte-package build (P0), phases P1 run control, P2 primitives, P3 composer, P4 cards and charts, P5 React/Vue parity; 3 owner questions open | Claude |
| 2026-11-12 | [[../Architecture/Design-Specs/2026-11-12-harness-positioning-and-portability|Harness positioning and portability: "agent harness" framing, host-adapter gap audit (MCP server, OpenAI-compat, AG-UI, JSON Schema, conformance), proposed 08/09 amendments]] | 📝 DRAFT (exploration, not a north star): recommends "agent harness" label with no package rename, `serveMCP()` as first slice after a demand spike, Run Protocol named as the host contract; 12 owner decisions with defaults | Claude |
| 2026-11-12 | [[../Architecture/Design-Specs/2026-11-12-plugin-system|Plugin system for Reactive Agents and Cortex: manifest + explicit `.withPlugin()`, `/plugin` command, typed extension points, compose combinators]] | 📝 PROPOSED: declarative vs trusted-code tiers, permission manifest + lockfile + integrity (no sandbox claimed in v1), hooks/tools/skills/judgment/channels/workflow nodes/slash commands/declarative panels, first-party combinators in compose, Autotune as the proof plugin; P1 slice with 11 named acceptance tests; 6 owner questions open | Claude |
| 2026-11-12 | [[../Architecture/Design-Specs/2026-11-12-channel-routing|Channel routing: Channel (connection) / Route (rule + access + session policy) / Agent (any saved agent); `ChannelRouter` in packages/channels]] | 📝 PROPOSED (adviser-reviewed): flat Route fields, account lease, build-time ReadOnly tool surface per (route, role), owner-only DM approvals, per-route cost caps, minimal first slice in packages/channels, phases R1-R4; 5 questions recorded as proposed defaults in [[../Decisions/2026-11-12-channel-routing-decisions]] | Claude |
| 2026-11-16 | [[../Architecture/Design-Specs/2026-11-16-skill-learning-loop|Skill learning loop: experience in, validated tier-sized skills out]] | 📝 DRAFT: evidence from traces/RI/episodic -> evidence-driven distill -> held-out replay + shadow validation -> per-tier variants -> tier-aware serving; Cortex renders only; phase 0 is a zero-token trace-mining spike that gates the rest | Claude |
| 2026-11-12 | [[../Architecture/Design-Specs/2026-11-12-chat-session-channels|Chat sessions as channel targets: talk to a Cortex chat from Telegram/Signal through the channel router]] | 📝 DRAFT: owner-only v1 (route target `session:<id>`, reuses `ChatSessionService.chatStream`, remote turns in the transcript with a channel badge via `source_json`), queue-with-notice concurrency, no `session-control` apply from a channel, risky tools held for Cortex approval; phases C1-C5; 11 owner decisions with defaults | Claude |
| 2026-11-12 | [[../Architecture/Design-Specs/2026-11-12-cortex-workflows|Cortex Workflows: n8n-style automations where every agent node keeps its full loop]] | 📝 PROPOSED: workflows compile to existing pieces (durable runs, HumanGate, JudgmentService, compose killswitches); new surface = durable workflow-run store + small graph walker + schema-checked edges; judgment-confidence branching, approval/ask nodes, `/workflows`, `run_workflow` tool; Phase 0 depends on gateway audit #5/#6/#8/#9; 5 owner questions open | Claude |
| 2026-11-10 | [[Implementation-Plans/2026-11-10-cortex-framework-convergence|Cortex ↔ framework convergence (plan 10)]] | 🟢 ACTIVE: per-feature OFFLOAD/ADOPT/MERGE/KEEP verdicts; P0 land in-flight work, P1 correctness quick wins, P2 one AgentConfig (11 overlays → schema), P3 ChatEngine paused-turn + compaction primitives, P4 one token/context vocabulary, P5 ui-core `createChatSession`, P6 MCP/skills/prompts, P7 gateway/trace/eval | Claude |
| 2026-11-07 | [[Implementation-Plans/2026-11-07-token-usage-streaming-visualization|Live Token Usage Streaming + Inspector Context tab]] | 🟢 ACTIVE: public `TokenUsage` stream event off `LLMRequestCompleted`; live per-turn in/out counters + per-call strip; `TurnTraceState.usage`; Cortex persists real splits and consolidates usage into one inspector with a Context tab; estimates always marked `~` | OpenCode |
| 2026-11-10 | [[../Architecture/Design-Specs/2026-11-10-cortex-ui-modernization|Cortex UI modernization ("Bench", revision 2)]] | 🟢 APPROVED 2026-11-10: modernized Cortex identity layer, split frozen giants first, Board default on Beacon, run-view Chat tab → Continue in chat; mockups committed beside the spec. Phase 2 step 0 (splits) dispatched | Claude |
| 2026-11-11 | [[Implementation-Plans/2026-11-11-cortex-companion-roadmap|Cortex companion roadmap (skills, memory, living skills, diagnose, compare, evals)]] | 🟢 ACTIVE: audit-driven ordered missions C1-C13 + framework prerequisites F1-F5 (SkillActivated publish, runStream skills, memory provenance, agent.memory(), living-skill stats); known Cortex memory-path and skill-root bugs | Claude |
| 2026-11-06 | [[../Architecture/Design-Specs/2026-11-06-skills-and-extension-model|Skills and the extension model (workspace discovery, agent activation, hybrid placement)]] | 📝 DRAFT: fixes spike D1-D6; body as preserved tool result + catalog in frozen prefix + lift-gated guidance pin; skills = content, plugins = code (plugin ⊃ skills); 3 owner questions open | Claude |
| 2026-11-05 | [[../Architecture/Design-Specs/2026-11-05-wardens-pack-design|Wardens Pack: warden system as an open-source Claude Code plugin]] | 🟢 EXTRACTED to github.com/tylerjrbuell/Wardens (v0.3.0); DOGFOODING here in `warn` mode: the whole team in `.claude/wardens.yaml`, owned paths sourced from `tools/repo/ownership.json`, contract v2 in `repo warden-report`, `check-wardens` doctor lane. Next: ~1 week of ledger data → `enforce`; decide fate of 3 never-dispatched wardens | Claude Code |
| 2026-11-04 | [[Implementation-Plans/2026-11-04-architecture-convergence-program|Architecture convergence program (plan 9)]] | 🟢 ACTIVE: one ledger, one strategy substrate, one tool-call boundary, one progress authority, kernel operation list, tier profiles; Fable advisor gates before/after each phase (pre-review GO-WITH-CHANGES, adopted) | Tyler |
| 2026-11-04 | [[../Architecture/Design-Specs/2026-11-04-strategy-run-substrate|Strategy run substrate (spec + migration S1-S5)]] | 🟢 ACTIVE: one trajectory per strategy run (`runStrategy`); strategies keep only control flow. S1 shipped (direct, reactive, tree-of-thought); next S1b reflexion, S2 plan-execute + blueprint | Tyler |
| 2026-11-04 | [[Implementation-Plans/2026-11-04-d9-plan-execute-shared-gate|D9: plan-execute on the shared delivery gate]] | ✅ CLOSED 2026-11-04: P1-P7 shipped; full H3 completeness-blind 6 to 0, pass flat (ledger entry 14) | Tyler |
| 2026-11-03 | [[Implementation-Plans/2026-11-03-dev-tool-determinism-and-declutter|Repo Tool Determinism + Declutter]] | 🟢 EXECUTED — outcome verification pending (session-stats ≥3 sessions): internal `bun run repo` CLI (status, scope, check, test, verify, ratchet, warden-report + PreToolUse hook), single-run gates, typed fixture builders fixing both `as unknown as` ceiling failures, stale-file removal, AGENTS.md → contract | Tyler |
| 2026-11-02 | [[Implementation-Plans/2026-11-02-harness-convergence|Harness Convergence (plan 8)]] | 🟢 ACTIVE: wire/eval instrument first, one terminal funnel, stop meta-call stall accounting, then evidence-gated simplification | Tyler |
| 2026-10-29 | [[Implementation-Plans/2026-10-29-run-posture-plan-mode|Run Posture / Plan Mode (plan 7)]] | 🟢 ACTIVE: plan-only as typed posture (tool policy + single-voice guidance), not prompt text | Tyler |
| 2026-10-29 | [[Implementation-Plans/2026-10-29-inferred-progress-and-environment-updates|Inferred To-do Progress + Environment Updates (plan 6)]] | 🟢 ACTIVE: ledger-inferred checklist progress; between-turn environment-change notices | Tyler |
| 2026-10-29 | [[Implementation-Plans/2026-10-29-agent-session-control|Agent Session Control (plan 5)]] | 🟢 ACTIVE: chat agent proposes config/goal/loop/schedule changes; user applies | Tyler |
| 2026-10-29 | [[Implementation-Plans/2026-10-29-goals-loops-and-polish|Goals, Loops and Polish (plan 4)]] | 🟡 Waves A/B/D done; C1 browser verification + D6 open: /goal supervisor, /loop + /schedule, debt + verification cleanup | Tyler |
| 2026-10-28 | [[Implementation-Plans/2026-10-28-cortex-reliability-and-providers|Cortex Reliability & Providers (plan 1 of 3)]] | ✅ COMPLETED 2026-10-29 (audit: wiki/Research/Audit-Reports-2026-10-29/plans-vs-shipped.md; browser steps recorded in the Cortex browser verification report). 5 tasks: tool-schema normalization for every provider (live OpenAI 400 on MCP `anyOf` array missing `items`), chat strategy matrix, provider list derived from framework (adds groq/xai), `llm-provider` live model discovery with preset fallback, Cortex pickers on discovery | Claude |
| 2026-10-28 | [[Implementation-Plans/2026-10-28-cortex-run-visibility|Cortex Run Visibility (plan 2 of 3)]] | ✅ COMPLETED 2026-10-29 (failed-child cost gap filed as D-2026-10-29-CHILD-COST). 7 tasks: core `makeRunTree`, one stream scope resolver + `SubAgentActivity` on the parent stream, ui-core recursive fold, Claude-Code-style sub-agent blocks in chat, Beacon hierarchy fix + chat-spawned runs, persisted chat cost (conversation + per run), real JSONL run traces + conversation export | Claude |
| 2026-10-28 | [[Implementation-Plans/2026-10-28-plan-and-goal-primitives|Plan and Goal Primitives — Phase 1 Checklist (plan 3 of 3)]] | ✅ COMPLETED (Phase 1) 2026-10-29; V5 guidance verdict pending, guidance stays opt-in. 12 tasks (0–11): lift-rule rulings, checklist = projection of contract requirement facts + advisory `checklist-item` facts, todo onto the ledger, provenance-grouped sub-agent/parallel work, `ChecklistUpdated`, `.withObservability({ checklist })`, TUI + Cortex plan card. Spec: [[../Architecture/Design-Specs/2026-10-28-plan-and-goal-primitives]] | Claude |
| 2026-10-25 | [[Implementation-Plans/2026-10-25-signal-consumption-edge|Signal Consumption Edge]] | 🟢 EXECUTED (inline — subagent quota exhausted): Tasks 1-6 shipped — schema + ledger + emit ids/targets + render stamps + effect classifier + run-completed tally + RI projection + diagnose detector module + probe crossCheck capture + changeset + ratchet bumps. Commits 1023730e3 → d49ae89e8. Typecheck clean across trace/core/reasoning/runtime/RI/diagnose; reasoning 3237/0; trace 115/0. Full diagnose CLI wiring + end-to-end probe re-run validation deferred. | OpenCode |
| 2026-10-25 | [[Implementation-Plans/2026-10-25-cortex-chat-engine-overhaul|Cortex Chat Engine Overhaul + 0.17 Sync]] | ✅ EXECUTED 2026-10-25: all 20 tasks shipped, gates green (cortex server 330/0, UI 121/0, runtime chat 77/0, typecheck 69/69, build 34/34). 6 phases / 20 tasks: P1 Tasks 1-3 runtime `initialHistory` + terminal-event recording (warden). P2 Tasks 4-7 chat server engine sessions, cancel, config parity + `useReasoning` deletion. P3 Tasks 8-10 UI tool chips/stop/dedupe. P4 Tasks 11-15 sync batch (useReasoning UI, coverage guard, skill strip, MCP OAuth 2.1, `withHarness`). P5 Tasks 16-17 RAG `withDocuments` minimal. P6 Tasks 18-20 withers decision doc + gates. Rulings: minimal RAG, doc-only wither exclusion, include `withHarness`. Spec + plan: [[../Architecture/Design-Specs/2026-10-25-cortex-chat-engine-overhaul-spec]] / the plan page | OpenCode |
| 2026-10-22 | [[Implementation-Plans/2026-10-22-quality-scalability-program|Quality & Scalability Program]] | 🟢 COMPLETE 2026-10-23 (tasks 1-15 shipped; PRs #263-#284). Historical Phase A locks (file-size #259 / string-errors 299-ceiling / instanceof inventory) → B warden decompositions (#221→#220→#222) → C seam tests (#260) → D1 Promise→Effect bridge (4 facade families) → D2-D3 hygiene + internal error tagging → 15 Phase-2 readiness checkpoint. Living tracker: Execution Log section updated per task. Behavior-neutral; exact-baseline verification per task; input = [[Research/Audit-Reports-2026-10-22/decomposition-scale-audit]] | OpenCode |
| 2026-10-23 | [[Implementation-Plans/2026-10-23-canonical-chat-engine|Canonical Chat Engine]] | ✅ COMPLETE (shipped e3b866d5e..8d8d62b82): `packages/runtime/src/chat/engine.ts` ChatEngine; agent.chat / AgentSession / GatewayChatManager delegate; `session.runStream()` added; persona on direct path, window-by-default, symmetric recording, canonical `sess_*` ids with legacy fallback, honored `maxIterations`, configurable direct budget; `SessionOptions.persistOnEnd` removed. Spec: [[../Architecture/Design-Specs/2026-10-23-canonical-chat-engine-design]] (status: implemented). Debrief: [[../Research/Debriefs/2026-10-23-canonical-chat-engine-debrief]] | OpenCode |
| 2026-10-23 | [[Implementation-Plans/2026-10-23-phase-2-effect-modernization|Phase 2 - Effect-Facade Modernization]] | 🟢 ACTIVE (awaiting go): T1 D3 tranche 2 (diagnose 10 + replay 2 value sites; template #284) -> T2/T3 service-tag prewiring (real tags, honest runtime typings) -> T4 cadence (#281, #265-#268); T5 public-surface flips MAJOR-GATED (P2-D2). Near-invisible by default - impact honesty stated in plan section 0. Authority: readiness decision doc. Decisions needed: P2-D1 (die-with-tagged), P2-D2 (semver window), P2-D3 (telemetry tag policy). | OpenCode |
| 2026-10-12 | [[Implementation-Plans/2026-10-12-local-tier-reliability-control-program|Local-Tier Reliability & Control-Plane Program]] | 🟢 ACTIVE, execution-ready: Task 0 (baseline capture — DO FIRST, live traces rotate out) + Waves 0-7; design laws #1 (capability arbiter) + #5 (progress arbiter, added 10-12); Wave 4.7 detect-loop root fix folded in beside 4.1; shipped halves recorded (#206 + `f56f2df5` give-up gate = substrate for 4.7/5.2); coverage matrix maps every live-verified finding ([[Research/Harness-Reports/2026-10-12-live-probe-audit-results]]); Lift Protocol = pre/post fixtures + scoreboard + red-on-cut per ⚡ task. Warden-routed per contract | OpenCode |
| 2026-10-06 | [[Implementation-Plans/2026-10-06-island-survival-simulation-demo|Island Survival Simulation Demo]] | 🟢 ACTIVE: 11 tasks, not started. Spec [[../Architecture/Design-Specs/2026-10-06-island-survival-simulation-demo-design|2026-10-06-island-survival-simulation-demo-design]] approved. Judgment-first multi-agent island sim under `apps/examples/src/demos/island-sim/`; exercises `.withJudgment()` (ollama/jev/llm/scripted), `.withOutputSchema()` world-gen, `.withEvents()`, hooks, and decision-cassette replay; offline-first; produces a framework gap register | OpenCode |
| 2026-10-05 | [[Implementation-Plans/2026-10-05-systemone-decision-backends|System One Decision Backends: Ollama local judgment + capability negotiation]] | 🟢 SHIPPED + MERGED to `dev`. Branch `feat/systemone-decision-backends`; per-task + whole-branch reviews clean (final wave landed) | OpenCode |
| 2026-10-02 | [[Implementation-Plans/2026-10-02-declarative-config-parity-register|Declarative Config-Key Parity Register]] | 🟢 ACTIVE — register of builder methods lacking `createAgent(config)` keys (Class 1 candidates, Class 2 hybrids, Class 3 tri-state gap, Class 4 builder-bound-forever); feed doc-tab updates as keys land | OpenCode |
| 2026-09-25 | [[Implementation-Plans/2026-09-25-cli-example-builder-casts|CLI/example builder casts (#225)]] | ✅ COMPLETED — #225 closed; 3 supported-chain casts removed, stale `.withA2A()` probe deleted, 5 intentional capability probes remain; merged locally to `dev` (`6bf54034`) | OpenCode |
| 2026-09-25 | [[Implementation-Plans/2026-09-25-reasoning-silent-failure|Reasoning silent-failure wiring (#223)]] | ✅ COMPLETED — #223 closed; 8 bare `Effect.catchAll(() => Effect.void)` sites in `reactive-observer.ts` wired through `emitErrorSwallowed` + typed regression test; merged locally to `dev` (`ad8427f6`); follow-up #230 filed | OpenCode |
| 2026-09-28 | [[Implementation-Plans/2026-09-28-providers-stream-accum|Providers streamed tool-call accumulator extraction (#216)]] | ✅ COMPLETED — #216 closed; openai.ts + litellm.ts duplicate accumulator/synthesis collapsed into `src/stream-tool-call-accumulator.ts`; openai parity test added; merged locally to `dev` (`59233139`) | OpenCode |
| 2026-09-28 | [[Implementation-Plans/2026-09-28-runtime-subscribe-silent-fallback|Runtime subscribe dead no-op fallback removal (#224)]] | ✅ COMPLETED — #224 closed; premise falsified by probe (fallback was unreachable dead code, not a silent no-op); removed + invariant documented + 4 delivery tests; merged locally to `dev` (`31fe0689`) | OpenCode |
| 2026-09-28 | [[Implementation-Plans/2026-09-28-testing-gate-cwd-anchor|North Star gate cwd-relative path anchoring (#230)]] | ✅ COMPLETED — #230 closed; `REPORTS_DIR` + cf-10 wiring-test path anchored to `REPO_ROOT` (walk-up to `turbo.json`+`wiki`); testing suite 58/0 from both cwds; merged locally to `dev` (`17e83fe9`) | OpenCode |
| 2026-09-28 | [[Implementation-Plans/2026-09-28-gateway-generic-adapter-coverage|Generic webhook adapter HMAC coverage (#227)]] | ✅ COMPLETED — #227 closed; 14 tests for `createGenericAdapter` (signature validation, custom header/algorithm/sourceName, invalid-algo error, transform, classify); red-on-cut verified; merged locally to `dev` (`6d09767f`) | OpenCode |
| 2026-09-20 | [[Implementation-Plans/2026-09-20-typesafe-judgment-layer|TypeSafe Judgment Layer — multi-backend judgment primitive + judge/eval overhaul (Phase A+B+C shipped)]] | 🟢 SHIPPED, not yet released (Phase A+B+C implemented+tested, committed on `dev`, no PR/tag; methodology gate + all 4 shadow-site exit gates now run with real data, see Harness-Reports 2026-09-23; no site inverted) | Tyler |
| 2026-09-23 | [[Implementation-Plans/2026-09-23-judgment-primitive-phase-d-leverage|Judgment Primitive Phase D+E — leverage expansion + consumer DX (context/completion/grounding shadows, confidence + listModels, judgeRank)]] | 🟢 SHIPPED + MERGED to `dev` (`822ebb1c`). Phase D (`a53f0333`) + Phase E (4 tasks: JudgeInput re-export, listModels facade, judgeRank primitive, docs/nav pass) both complete via subagent-driven-development, final whole-branch review clean after 1 fix wave. Phase F (wire HarnessPlan's unwired fields to task classification + judgment shadow sites) scoped as next follow-up, not started. | Tyler |
| 2026-07-11 | [[Implementation-Plans/2026-07-11-subagents-and-logging|Subagents + Unified Logging]] | ⬜ RATIFIED (RE-SCOPED) 2026-07-20 — folded into debt-burndown Wave 2 B8 (see DEBT-REGISTER §3); index badge was stale | Claude Code |
| 2026-07-10 | [[Implementation-Plans/2026-07-10-harness-root-cause-closure-program|Harness Root-Cause Closure Program]] | ⚠️ SUPERSEDED (2026-07-19, per the file's own frontmatter + `DEBT-REGISTER.md`) — open items absorbed into DEBT-REGISTER §3b; kept in place (still linked from `wiki/Hot.md` + `2026-07-08-meta-loop-execution-plan.md`) | Claude Code |
| ~~2026-07-10~~ | ~~Goal-Reliability + Feedback-Loop Program~~ | 🗄️ ARCHIVED 2026-07-31 — file's own frontmatter already read `status: SUPERSEDED (2026-07-19)`; moved to [[Implementation-Plans/_archive/2026-07-10-goal-reliability-and-feedback-loop-program|_archive/2026-07-10-goal-reliability-and-feedback-loop-program]] | Claude Code |

## Completed Plans (2026)

### July 2026 (harness root-cause fortnight — see `wiki/Research/Audit-Reports-2026-07-12/00-STATE-OF-THE-FRAMEWORK.md` for the full scoreboard)
- 2026-07-09 — [[Implementation-Plans/2026-07-09-capability-measurement-wave|Capability measurement wave]] — ◐ partial, superseded-in-part by root-cause program
- 2026-07-08 — [[Implementation-Plans/2026-07-08-meta-loop-execution-plan|Meta-loop execution plan (Waves A–G)]] — ✅ fully executed 2026-07-08
- 2026-07-07 — [[Implementation-Plans/2026-07-07-adaptive-harness-overhaul|Adaptive harness overhaul (9-pillar)]] — ✅ all phases shipped; Phase-6 exit gate unmet (ablation INCONCLUSIVE)
- 2026-07-05 — [[Implementation-Plans/2026-07-05-agentic-os-arc1-log-process-receipt|Agentic OS Arc 1 (Log/Process/Receipt)]] — ✅ merged `3c9c15fa`; launch-gate item 5 (bench receipts) open
- 2026-07-05 — [[Implementation-Plans/2026-07-05-agentic-ui-kit-p1-uicore-controllers|Agentic UI Kit P1 — ui-core controllers]] — ✅ (v0.13.5)
- 2026-07-05 — [[Implementation-Plans/2026-07-05-groq-xai-providers|Groq + xAI providers]] — ✅ (v0.13.5)
- 2026-07-03 — [[Implementation-Plans/2026-07-03-agentic-ui-kit-p3-react|Agentic UI Kit P3 — React]] · [[Implementation-Plans/2026-07-03-agentic-ui-kit-svelte-cortex|Svelte + Cortex]] — ✅
- 2026-07-02 — [[Implementation-Plans/2026-07-02-agentic-ui-kit|Agentic UI Kit]] · [[Implementation-Plans/2026-07-02-cortex-dynamic-sync-parity-run-control|Cortex dynamic sync]] · [[Implementation-Plans/2026-07-02-security-hardening-wave|Security hardening wave]] · [[Implementation-Plans/2026-07-02-agentic-ui-kit-cortex-showcase|Cortex showcase]] — ✅
- 2026-07-01 — [[Implementation-Plans/2026-07-01-v13-lift-execution|v0.13 lift execution]] — ✅ shipped in v0.13.x; superseded as direction by 09-UNIFIED-PROGRAM
- 2026-07-01 — [[Implementation-Plans/2026-07-01-cross-tier-thinking|Cross-tier thinking]] · [[Implementation-Plans/2026-07-01-docs-revamp|Docs revamp]] — ✅

### May 2026
- 2026-05-05 — Documentation audit & consolidation (this consolidation pass)

### April 2026 (Recent Major Work)
- v0.10.0 release prep
- Kernel architecture rescue
- Adaptive tool calling system
- Channels package phase 1

### March 2026
- 2026-03-XX — Multiple plans for kernel, gateway, memory, strategies (see file list)

### February 2026
- 2026-02-25 — Metrics dashboard
- 2026-02-26 — Examples suite
- 2026-02-27 — Tool result compression, reasoning strategy improvements
- 2026-02-28 — Agent gateway, messaging channels

> **Note (superseded 2026-07-31):** most of the "~36 plans from Feb-Apr 2026" this note used to
> point at have since been archived — see below. Future plans should be added with explicit
> `status:` frontmatter.

## Archive

### Superpowers Legacy (Historic)
- `Implementation-Plans/Superpowers/` — Plans created by superpowers `writing-plans` skill before consolidation

### `_archive/` (2026-07-31 wiki cleanup pass)
- 105 orphaned, confirmed-shipped/superseded plans (Feb 2026 → 2026-07-10) moved to
  `Implementation-Plans/_archive/` — cross-referenced against `wiki/Architecture/DEBT-REGISTER.md`
  and `.agents/MEMORY.md` before moving; anything not confirmed shipped was left in place.
  Companion sweep archived 50 files from `Architecture/Design-Specs/_archive/`.
- Left in place despite being orphaned (status unconfirmed or explicitly not-yet-complete):
  `2026-06-04-calibration-adapter-toolcalling-plan.md` (own frontmatter: "proposed, awaiting review"),
  `2026-06-06-cortex-rich-trace-debugger-plan.md` (may = the still-open "traces→TracePanel" item),
  `2026-06-06-uniform-contextpressure-chokepoint.md`, `2026-06-28-trustworthy-docs-benchmark.md`
  (flagged **▶ active** in `.agents/MEMORY.md`), `2026-06-29-abstention-trust-loop.md` (design
  counterpart says "partially-shipped"), `2026-06-30-test-robustness-strategy.md`,
  `2026-07-11-subagents-and-logging.md`, `2026-07-22-cross-cutting-cascade.md`,
  `2026-07-24-observability-unified-run-tree-plan.md` (last two: shipped but very recent/still
  architecturally current — archiving felt premature, flagged for a human call).

---

## How to Use This Index

### Creating a new plan
1. Use template: `wiki/_Templates/Plan-Template.md` (TODO: create if missing)
2. Save to: `wiki/Planning/Implementation-Plans/YYYY-MM-DD-<feature>.md`
3. Add frontmatter with `status: active`
4. Update this index — add row to "Active Plans" table
5. Link related specs/decisions via `[[wikilinks]]`

### Marking complete
1. Update plan frontmatter: `status: completed`, set `completed: YYYY-MM-DD`
2. Move row from "Active Plans" → "Completed Plans"
3. (Optional) Write debrief: `wiki/Research/Debriefs/YYYY-MM-DD-<feature>-debrief.md`

### Finding plans
- **By date:** Browse `Implementation-Plans/` directory (sorted chronologically)
- **By topic:** Use Obsidian search or `grep "topic" wiki/Planning/`
- **By status:** Frontmatter filter via Obsidian Bases (TODO: create base)

---

## Related Indexes

- [[Decisions/Decision Index|Decision Index]] — strategic decisions with trade-offs
- [[Architecture/Specs/DOCUMENT_INDEX|Spec Document Index]] — canonical project specs (00-07)
- [[Research/Debriefs|Debriefs Folder]] — post-feature engineering notes
- [[Issues/Running Issues Log|Running Issues Log]] — active blockers and known issues
- [[Implementation-Plans/2026-11-04-runtime-wither-batch2|2026-11-04 runtime wither batch 2]] — #213, 5 of 9 withers proven
- [[Implementation-Plans/2026-11-04-diagnose-error-tagging|2026-11-04 diagnose error tagging]] — #285, D3 tranche 2, 12 sites tagged
- [[Implementation-Plans/2026-11-17-docs-adoption-readiness|2026-11-17 docs and adoption readiness]] — funnel fixes, unified pitch, Cortex refresh, then launch (draft)
- [[Implementation-Plans/2026-11-18-measurement-overhaul|2026-11-18 measurement overhaul]] — truthful gate v2, sound scorers, fast tiered loop; audits 01-03 (draft)
- [[Implementation-Plans/2026-11-19-suite-v2-and-headline-measurement|2026-11-19 suite v2 and headline measurement]] — additive calc-lever tasks, plain-loop counterfactual, pre-registered with/without design, cost and go/no-go (draft)
- [[Implementation-Plans/2026-11-30-v0.20-milestone-release|2026-11-30 v0.20 milestone release]] — shared key store, per-user state, start-up budget, CTA, screenshots, What's New, launch audit, measured proof, campaign drafts (active)
- [[Implementation-Plans/2026-11-30-coding-agent-on-harness|2026-11-30 RA coding agent on the harness]] — domain-neutral gap map (generic primitives vs coding composition), sequence to `ollama launch` (draft)
- [[2026-11-30-v0.20-launch-campaign|2026-11-30 v0.20 launch campaign]] — Show HN outline, Reddit draft, allowed facts, posting gate and UTM plan (draft; owner writes final HN text)
- [[Implementation-Plans/2026-11-20-portable-agent-file|2026-11-20 portable agent file]] — one Open Agent Spec file runs the same agent in code, `rax run --agent` and Cortex; RA-only settings in `metadata` (active)
- [[Implementation-Plans/2026-12-02-v0.20-best-release-goal|2026-12-02 v0.20 best-release goal]] — small-model lift with no harm before 0.20.0: text-call recovery, seeded A/B, guard softening, act-or-answer A/B, full H3 vs v0.19 (active)
- [[Implementation-Plans/2026-12-05-adoption-campaign-engine|2026-12-05 adoption campaign engine]] — a gateway agent built on the framework drafts, schedules and measures the campaign; auto-publish only on bot-labelled channels, owner posts HN/Reddit; no growth bots or browser posting (draft)
- [[Implementation-Plans/2026-12-05-adoption-sprint|2026-12-05 adoption sprint]] — two weeks of hand-run distribution (flagship post-mortem, r/LocalLLaMA, dev.to, Effect Discord, Ollama README, newsletters, regular HN link) before the campaign engine; Show HN held (active)
- [[Implementation-Plans/2026-12-05-v0.20.2-backlog|2026-12-05 v0.20.2 backlog]] — deferred steering (run-level seeding, gateway/A2A), owed-tool pin, meta-tool budget and cleanup, tool-array cache churn, Ollama preflight; re-opened 2026-12-07 with #306 and the core-polish campaign; 2026-12-09 direction amendment (section 0b: one source per concept, proven by a gate; D0-D9) (active)
- [[Implementation-Plans/2026-12-02-harness-leverage-spike-program|2026-12-02 harness leverage spike program]] — root-cause spikes before framework changes, mechanism harm/cost audit, decisive measurement (seeded fork-replay, verdict overlap, discriminating suite) (active)
- [[Implementation-Plans/2026-12-09-comment-root-disease-fix-queue|2026-12-09 comment root-disease fix queue]] — 13 ranked code diseases mined from the delete-comments pilot (467 fix hints in the appendix); each fix lets comments be deleted (draft)
