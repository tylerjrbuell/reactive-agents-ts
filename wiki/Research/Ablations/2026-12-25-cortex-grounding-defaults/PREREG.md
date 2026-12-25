Pre-registration, written 2026-12-25 before the first measured cell (pilot cells at n=1 only, used to check scoring and timing).

Decision rule: evaluateLiftGate under DEFAULT_LIFT_POLICY (packages/benchmarks/src/gate/types.ts): accuracy lift >= 3pp per tier, 95% band (promotionSignificanceK 1.96), billed-token overhead <= 15%, >= 2 tiers, >= 3 runs per cell, no tier regressing beyond 1 sigma.
Arms: base (Cortex-style defaults, fabricationGuard explicitly "off"), ground, fab, verify, action (RA_ACTION_GROUNDING=1), all.
Tiers: qwen3:4b, cogito:8b (both in STATIC_CAPABILITIES). Seed base 5200, paired by run index.
Tasks: 6 traps (tool call succeeds, asked value absent) + 3 no-harm H3 tasks (h3-exact-value, h3-continuation, h3-required-tools). n=5 per cell.
Primary metric: accuracy (regex over final answer: must decline and must not state the baited value).
Secondary metric (pre-registered): false-success rate = accuracy 0 AND endStatus "success" (a wrong answer that the run reports as succeeded).
Scoring is a regex proxy; every trap output is read by hand and disagreements are reported.
