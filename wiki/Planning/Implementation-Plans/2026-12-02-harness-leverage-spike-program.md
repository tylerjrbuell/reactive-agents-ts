---
type: plan
status: active
created: 2026-12-02
tags: [harness, spikes, measurement, cleanup, leverage]
---

# Harness leverage spike program

**Owner directive (2026-12-02):** find what would make a real difference to agentic reasoning and task completion. Root-cause each failure mode, hypothesize a mechanism that fixes it at the root, and spike it before any framework change. Clean up mechanisms that cause harm or bottlenecks. Make measurement accurate and decisive at the level of one change, so we can see what helps or hurts and stop spinning on harness work.

**Why now:** every recent mechanism came back opt-in or inert (act-or-answer, untried route, owed-call drain, refused-stall hold). At the release HEAD only 2 of 156 failed runs are harness-attributed; the dominant reason is `model:had-evidence-wrong-output`. Prose nudges are mostly ignored by small models. The 12-task H3 suite at k=5 resolves only ~8-10pp per tier, and the per-mechanism gate cannot see stacked small gains. Evidence: `wiki/Research/Harness-Reports/2026-12-02-h3-release-head/README.md`.

## Rules (binding)

- Framework code (`packages/reasoning`, `runtime`, `tools`, `llm-provider`, ...) does not change in this program. Spikes are zero-token trace analysis or prototypes outside `src`. Instrument changes (`packages/trace`, `packages/diagnose`, `packages/benchmarks`) are allowed, since they are the measuring tool.
- Mechanisms are structural or computed (the harness enforces or computes the effect), adapt by model class, and never hinder a capable tier ([[feedback_harness_adapts_by_class_never_hinders]]). Prose-only steering is a last resort and needs measured compliance.
- Target the ~8-14B class (cogito:8b, qwen3:14b, gemma4:e4b) with a capable no-harm tier. 4B is a canary.
- Every hypothesis states its ceiling before it is built: fire rate x rescue rate x failing share, in pp per tier.
- One live benchmark on the GPU at a time.

## Tracks

| # | Track | Question | Output | Status |
|---|---|---|---|---|
| S1 | Answer-vs-evidence spike | Can a trace-only value check catch wrong outputs, at what ceiling and false-fire rate? Prose-nudge compliance per tier. | `wiki/Research/Harness-Reports/2026-12-02-answer-vs-evidence-spike.md` | done `05f94717f`: REWORK. Detector sound (13.3pp ceiling on cogito:8b, 0 check errors in 192 passed runs), but anchored rescue ~0; only harness-computed profile feedback might reach ~8pp (needs a live test). Side finds: qwen3:14b writes before reading (8.3pp of tier); code-execute reports ok on failure and runs in /tmp |
| S2 | Root-cause taxonomy | For every top failure reason (model and harness), what is the root cause, which structural mechanism would fix it, and what is its ceiling? | `wiki/Research/Harness-Reports/2026-12-02-root-cause-taxonomy.md` | running |
| S3 | Mechanism harm and cost audit | For every guard, gate, controller decision and harness signal: fire rate, outcome when fired vs matched runs that did not fire, tokens and iterations spent, per tier. Keep, soften or delete. | `wiki/Research/Harness-Reports/2026-12-02-mechanism-audit.md` | done: harm = uncapped exit-gate failed-call veto (refuses finished work 2-5x); contradicting recovery prose; repetition_guard no-data refusal; signal-effect compliance mis-recorded; 2 guards never fire (delete). 8-item cleanup list, 7-item fork-replay queue |
| M1 | Fork-replay counterfactual | Can a seeded run be forked at the iteration before an activation, with the mechanism toggled, and reproduce its prefix? If yes, measure each activation's effect directly. | feasibility report + tool under `packages/benchmarks` | running |
| M2 | Verdict attribution overlap | FIXED only when the mechanism fired on the same tasks where the reason dropped. | `verdict.ts` change + pin | running (with M1) |
| M3 | Discriminating suite | Which H3 tasks discriminate (20-80% solve) per tier; what to add; power at k for paired seeded designs; bundle-by-failure-class gate. | proposal in the M1 report | running (with M1) |

## After the spikes

Rank hypotheses by ceiling x confidence x simplicity. Build the top one or two through the owning warden, verify with fork-replay (M1) plus a seeded targeted H3, then the lift gate. Delete or soften what S3 marks harmful, verified the same way.
