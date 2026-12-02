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
| S2 | Root-cause taxonomy | For every top failure reason (model and harness), what is the root cause, which structural mechanism would fix it, and what is its ceiling? | `wiki/Research/Harness-Reports/2026-12-02-root-cause-taxonomy.md` | done `ea86a9340`: dominant root = mental arithmetic over CSV evidence with broken compute routing; rw-7 false failure from never-executed calls counted as owed; qwen3:14b blind write. Top 3: write needs its input (build), computed table profile (fork-replay first), refuse unproduced measurements at write time (false-fire count first) |
| S3 | Mechanism harm and cost audit | For every guard, gate, controller decision and harness signal: fire rate, outcome when fired vs matched runs that did not fire, tokens and iterations spent, per tier. Keep, soften or delete. | `wiki/Research/Harness-Reports/2026-12-02-mechanism-audit.md` | done: harm = uncapped exit-gate failed-call veto (refuses finished work 2-5x); contradicting recovery prose; repetition_guard no-data refusal; signal-effect compliance mis-recorded; 2 guards never fire (delete). 8-item cleanup list, 7-item fork-replay queue |
| M1 | Fork-replay counterfactual | Can a seeded run be forked at the iteration before an activation, with the mechanism toggled, and reproduce its prefix? If yes, measure each activation's effect directly. | feasibility report + tool under `packages/benchmarks` | done `b2bc696f4`, `be5d823d5`: 108/110 cells replay identically, 5/5 control forks reproduce; needs hooks H1-H4 (in progress) |
| M2 | Verdict attribution overlap | FIXED only when the mechanism fired on the same tasks where the reason dropped. | `verdict.ts` change + pin | done `e96c9d1de` |
| M3 | Discriminating suite | Which H3 tasks discriminate (20-80% solve) per tier; what to add; power at k for paired seeded designs; bundle-by-failure-class gate. | proposal in the M1 report | done: 1-3 of 12 tasks discriminate per tier; MDE ~13pp seeded-paired at k=5 |

## Fix queue (from S1-S3; integrate after M1's live runs finish)

| # | Fix | Evidence | Owner | Status |
|---|---|---|---|---|
| F1 | Never-executed calls are not owed; bounded failed-call veto | S3 item 1, S2 rw-7 (gemma 6/6 solved, all failure) | kernel-warden | landed `ed2ef5100`; live check running |
| F2 | code-execute: truthful ok + typed failure kind, workspace cwd, explicit language | S1 F2, S2 (0/31 cogito calls succeed) | tools-warden | landed `11f4cb593`; live check running |
| F3 | A deliverable write needs its input read first | S2 top 1, S1 F1 (qwen3:14b +5.5pp ceiling) | kernel-warden | queued |
| F4 | Merge the contradicting recovery prose | S3 item 2 | kernel-warden | queued |
| F5 | repetition_guard: no-data refusal, per-tool count | S3 item 3 | kernel-warden | queued |
| F6 | signal-effect compliance record + stale origin strings | S3 item 4 | kernel-warden, then harness-warden | queued |
| F7 | Delete never-firing guards (meta_tool_dedup, unconsumed_evidence) | S3 item 6 | kernel-warden | queued |
| F8 | Guard refusals do not take the latest-result slot | S2 | kernel-warden | queued |
| P1 | Computed table profile (merges S1 rescue + S2 top 2) | S1, S2 | spike via M1 fork-replay | pending M1 |
| P2 | Refuse unproduced measurements at write time | S2 top 3 | zero-token false-fire count first | pending |

## After the spikes

Rank hypotheses by ceiling x confidence x simplicity. Build the top one or two through the owning warden, verify with fork-replay (M1) plus a seeded targeted H3, then the lift gate. Delete or soften what S3 marks harmful, verified the same way.
