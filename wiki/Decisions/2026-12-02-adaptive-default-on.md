---
type: decision
status: accepted
created: 2026-12-02
tags: [harness, ablation, lift-gate, default-on, adaptive]
---

# Adaptive default-on for harness mechanisms

**Owner direction (2026-12-02):** "We should default on the mechanisms that will positively affect the model running in the harness adaptively so that we can get lift where it counts and not hurt other models that could be negatively affected."

## Problem

The lift gate (`packages/benchmarks/src/gate`) promotes a mechanism to default-on only with >=3pp lift on >=2 tiers. Most real fixes target one failure class that only some model classes hit (act-or-answer on stalling models, thinking cut on thinking models). They fire in 0-5% of runs on other tiers, so they can never reach the bar and stay opt-in, and users never get the lift. Evidence: every 2026-12-02 mechanism ended opt-in or inert; H3 resolves ~13pp at best (`wiki/Research/Harness-Reports/2026-12-02-decisive-measurement.md`).

## Decision

1. **Mechanisms ship default-on in an adaptive form.** Each has an activation predicate on an observed failure class in the run (e.g. a stall observed, a thinking runaway in progress, a named input unread) and/or a declared capability or class signal (e.g. the model exposes thinking). Never a model id ([[feedback_harness_adapts_by_class_never_hinders]]).
2. **Inactive means untouched.** Where the predicate does not fire, the run is byte-identical to the mechanism being off. Zero activations on a tier is proof of no effect there.
3. **Gate for adaptive default-on**, per mechanism:
   - on every tier where it activates: no accuracy harm (the capable tier included), and either lift or an efficiency gain (model wall, calls or tokens per solved task);
   - per-activation effect measured by seeded fork-replay (rescue rate vs harm rate) where whole-run A/B is underpowered;
   - a tier with zero activations needs only its activation count.
4. **A harm pattern narrows the predicate; it does not keep the mechanism opt-in.** Example: act-or-answer committed qwen3:14b's chat draft on rw-2, so the predicate excludes a stalled reply that already is the deliverable's content.
5. **Observable:** each activation emits an activity-visible event, and run-started records the mechanism's mode, so verdicts and users can see what acted.
6. The >=2-tier rule still governs non-adaptive (always-on) mechanisms.

## Consequences

- `packages/benchmarks/src/gate` gains an adaptive mode (activation-aware per-tier verdict); the ablation-warden lift bar text in AGENTS.md and the warden prompt is amended to match.
- First candidates:
  - act-or-answer retry on an observed stall, with the predicate narrowed;
  - thinking off on the answer-only final iteration (thinking-capable models);
  - runaway-thinking stop on no progress;
  - prefetch of task-named inputs;
  - keeping `recall` on the tool list from iteration 1.

  Evidence: `wiki/Research/Harness-Reports/2026-12-02-efficiency-waste-census.md`, `wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/`.
