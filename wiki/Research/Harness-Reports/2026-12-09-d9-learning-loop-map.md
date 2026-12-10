---
type: research
status: complete
created: 2026-12-09
tags: [learning, memory, experience-store, skills, d9, v0.20.2]
---

# D9: cross-run learning path, wired or not (dev at `b98be20da`)

Read-only map by memory-warden for item D9 of the v0.20.2 backlog, section 0b. It re-checks [[2026-12-02-learning-pipeline-audit]]. Anchors spot-checked by the main thread: `reasoning-post-think.ts` `errors: []`, `learning.skillSynthesis` unread, `runJudgmentHealing` export-only.

## Headline

No code records "tool argument failed with shape X, then shape Y worked". The audit's option A (a recovery hint that names the failing argument path and renders its subschema) has shipped (`dc7cab369`, `1b256024c`). The in-run hint now fixes most retries, so a cross-run lesson can save at most the first failed attempt. **Spike before building.**

## Audit re-check

| Item | State on dev | Anchor |
|---|---|---|
| `learn` kernel capability | Dead: no Layer provided (not even Noop), `serviceOption` resolves None | `reasoning/.../learn/learning-pipeline.ts`; `kernel/loop/iterate-learn-seam.ts` |
| ExperienceStore errors | Written as `errors: []`; `toolCallObservations` has no producer | `runtime/.../agent-loop/reasoning-post-think.ts`; `memory/src/services/experience-store.ts` |
| Skill synthesis | RI layer built with `skillStore = undefined`, so the learning engine's write is dead; `local-learning.ts` is the only live writer. `learning.skillSynthesis` never read | `runtime/src/runtime-skills-layer.ts`; `reactive-intelligence/src/learning/learning-engine.ts`; `reactive-intelligence/src/types.ts` |
| Debrief store | Persists without memory when debrief is on (`00f022b50`) | `runtime/src/runtime-memory-layer.ts` |
| Learned aliases | Dead, marked deprecated; healing call sites pass `{}` | `llm-provider/src/calibration.ts`; `act/act.ts`, `act/tool-observe.ts` |
| Healing | Top-level parameters only; `runJudgmentHealing` has no production caller | `tools/src/healing/healing-pipeline.ts`, `judgment-healing.ts` |
| Recovery hint | **Fixed** (path-addressed subschema) | `act/recovery-hint.ts`; `act/tool-execution.ts` |
| Defaults | Memory off, experience learning off; Cortex never calls `withExperienceLearning` | `runtime/src/builder.ts` |

## Stage map

1. **Run end:** ExperienceStore write wired, no useful content, no trace event. `runLocalLearning` wired (RI on).
2. **Trace:** `tool-call-end` carries `args`, `ok`, `error`; steps carry the same. Everything needed to find a fail-then-succeed pair exists at run end.
3. **Distillation:** tool-argument lesson **unwired, no code**. Nearest piece: `argumentErrorTools(steps)` in `reason/tool-schema-allocator.ts` (in-run only). Debrief lessons are LLM-written, fallback empty. RI skill synthesis produces harness-setting recipes, no tool knowledge.
4. **Storage:** `experience_error_recoveries` table never written. Procedural memory and SkillStore written by `local-learning.ts`. Memory DB is per agent (the ExperienceStore JSDoc's "cross-agent" is wrong).
5. **Retrieval:** `ExperienceStore.query` ignores task text and tier, returns every recovery unfiltered by tool, patterns ahead of recoveries.
6. **Reuse:** tips via `appendExperienceTips` (cap 1 local, 3 otherwise; fenced as untrusted reference; only a log line). "Applying learned skill" only logs and sets metadata. Healing reuse dead.

## Trigger case (`notion-create-pages`, run `01M8T5D34AKW77R2Y8W7VXD6KJ`)

Capture at the ExperienceStore write in `reasoning-post-think.ts`: a pure function over `reasoningSteps` finds argument-validation failures followed by a success with different arguments, and emits `{tool, error path with indices as *, recovery as types only}`. Read back through `skill-postprocess.ts` into `reasoning-think.ts`. Missing: the distiller; a tool filter in `query` with recoveries first (else the local cap of 1 drops it); the Cortex switch; trace events for lesson written and lesson shown.

## Decision (main thread, 2026-12-09)

1. **Spike first, zero tokens (wave 2, harness-warden):** re-run the audit's `scan-fail-then-succeed.ts` in run order on traces recorded after `dc7cab369`. Build only if lesson keys match at least 30% of later argument-validation failures AND the lesson's accepted shape validates the later success in at least 80% of matches. Also measure failed attempts per recovered pair with the new hint; at about 1.0 the ceiling is about 2.9k tokens per pair, so drop it.
2. **If the spike passes, smallest slice** (default off, no new store, no schema change): runtime-warden (distiller, fill `errors`, pass tool names to `query`, two trace events); memory-warden (`query` tool filter, recoveries first, pin test); cortex-warden (setting to enable). Add "tool-argument lesson" to the ontology first. Known gap: no schema hash in the key, so a lesson can go stale.
3. **A/B rule (fixed now):** arms = lessons from one prior teaching run vs none; scripted MCP fixtures with nested `additionalProperties` and enum paths; tiers qwen3:4b, cogito:8b, gemini-3.1-flash-lite; n = 30 per arm per tier. KEEP only if first-attempt success on lesson tools rises at least 20 pp on at least 2 tiers (two-proportion p < 0.05), no accuracy regression above 3 pp, at most 2% token overhead on runs offered the tool but not needing it, and the capable tier shows no harm. Else KILL.
4. **Wire-or-delete, folded into the D1 SILENT-key follow-ups:** `learning.skillSynthesis` (live feature, missing switch: wire), the dead `skillStore` parameter on the learning engine, `runJudgmentHealing` (no caller), the `learn` capability with no Layer, learned aliases (already deprecated: delete in the next minor).
