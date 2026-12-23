---
type: research
status: draft
created: 2026-12-22
tags: [convergence, wave-0, power, mcnemar, paired-replay, non-inferiority, lift-gate]
---

# Wave 0 slice 0.4: power, paired replay and the non-inferiority leg

Design note only. It computes sample sizes and states a decision rule. It does not amend `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md`; that amendment is a separate step for the parent. Every number below was computed (script at the end), not quoted.

Terms: a **run** is one agent execution on one task; a bench cell holds several runs. Outcomes here are per-run pass/fail (Bernoulli).

## 1. Independent arms: how many runs for +3pp

Two arms, baseline pass rate `p`, variant `p + d` with `d = 0.03`. Two-sided `alpha = 0.05` (z = 1.9600), power 80% (z = 0.8416).

Per-arm n (normal approximation, pooled variance under the null):

```
n = ( z_a * sqrt(2 * pbar * (1 - pbar)) + z_b * sqrt(p1(1-p1) + p2(1-p2)) )^2 / d^2,   pbar = (p1 + p2) / 2
```

| baseline p | n per arm (pooled-null) | n per arm (unpooled) |
|---|---|---|
| 0.1 | 1,774 | 1,772 |
| 0.2 | 2,943 | 2,940 |
| 0.3 | 3,763 | 3,760 |
| 0.4 | 4,234 | 4,231 |
| 0.5 | **4,356** | 4,353 |
| 0.6 | 4,129 | 4,126 |
| 0.7 | 3,554 | 3,551 |
| 0.8 | 2,629 | 2,626 |
| 0.9 | 1,356 | 1,353 |

Verified: at p = 0.5 the figure is 4,356 runs per arm (4,353 with the unpooled variance). Worst case sits at p = 0.5 and falls toward the edges. One-sided `alpha = 0.05` (z = 1.6449) at p = 0.5 gives 3,429 per arm.

Consequence: a bench of 5 tasks x k = 5 runs per arm (25 runs) cannot resolve 3pp at any p. The standard error of the difference between two 25-run arms at p = 0.5 is 14.1pp, so the smallest difference resolvable at 80% power (two-sided 5%) is (1.96 + 0.84) x 14.1 = about 40pp. That is consistent with the standing finding that small bench gaps are noise. The current lift gate (`packages/benchmarks/src/gate/gate.ts`, `evaluateLiftGate`, defaults `minLiftPp: 3`, `minTiers: 2`, token cap in `gate/types.ts`) does not use the independent-runs formula above. It works on T paired task means per tier and sizes `runsNeeded` from the observed spread across tasks (`runsNeededFor`). Treat the table as the ceiling for an unpaired design and the gate's own `runsNeeded` as the operative per-cell figure.

Clustering caveat: k runs on the same task are correlated, so the effective n is below the run count. Every n in this note is a lower bound on the runs needed when runs are clustered by task.

## 2. Paired replay: McNemar with matched seeds

Design: the same (task, seed, recorded prefix) is run under both arms, so each pair yields one of four outcomes. Only the discordant pairs carry information: `p10` (baseline passes, variant fails) and `p01` (baseline fails, variant passes). Lift is `d = p01 - p10`; discordance rate is `psi = p01 + p10`.

Pairs needed (McNemar, normal approximation, two-sided `alpha = 0.05`, 80% power, `d = 0.03`):

```
n_pairs = ( z_a * sqrt(psi) + z_b * sqrt(psi - d^2) )^2 / d^2
```

| discordance psi | pairs needed |
|---|---|
| 0.03 | 260 |
| 0.05 | 434 |
| 0.10 | 870 |
| 0.15 | 1,306 |
| 0.20 | 1,742 |
| 0.30 | 2,614 |
| 0.40 | 3,487 |
| 0.50 | 4,359 |

Why matching cuts variance. With independent arms the difference has variance about `2 p q / n`. With matched pairs it is `psi / n`, and `psi = 2 p q (1 - rho)` where `rho` is the within-pair outcome correlation. At p = 0.5:

| within-pair correlation rho | psi | pairs needed | vs independent 4,356 per arm (8,712 runs) |
|---|---|---|---|
| 0 | 0.50 | 4,359 | same per-arm n, no gain (and 2 runs per pair) |
| 0.2 | 0.40 | 3,487 | 20% fewer |
| 0.4 | 0.30 | 2,614 | 40% fewer |
| 0.6 | 0.20 | 1,742 | 60% fewer |
| 0.8 | 0.10 | 870 | 80% fewer |
| 0.9 | 0.05 | 434 | 90% fewer |

Check: at rho = 0 the paired formula returns 4,359, equal to the independent 4,356 within rounding, as it must.

Cost accounting: a pair is two runs, so compare 2 x pairs with 2 x 4,356. Matching pays only when `rho` is above 0; the gain is large only when the harness change flips few outcomes (small `psi`). That is the common case for a chrome removal (it touches a minority of iterations), and the least likely case for a change that rewrites the whole prompt.

Preconditions (unverified until measured): the model server honours the seed, runs are reproducible on the same GPU, and the prefix fork replays to the same state (`packages/replay`). Measure `psi` first: run the A/A pair (identical arms, matched seeds). The observed A/A discordance is the noise floor and the real `psi` for the table above. If A/A `psi` is high (say above 0.3), matching buys little and the seeds are not doing their job.

Condition on the trigger: when a mechanism fires on a fraction `f` of runs, restrict the pairs to triggered states (prefix-fork at the trigger). The lift to detect is then `d_trigger`, not the diluted `f x d_trigger`, which is what makes small effects testable.

## 3. Non-inferiority leg for removals and simplifications

Scope: removing or simplifying a harness mechanism (the F6 class: delete chrome, fold a duplicate source). The promotion bar for ADDING a default-on mechanism is unchanged: lift of at least 3pp and token overhead of at most 15% on at least 2 tiers (`DEFAULT_POLICY` in `packages/benchmarks/src/gate/types.ts`). This leg is additional and applies only to removals.

Source of the margin: I could not find a document that defines "F6" by that label. The margin below is taken from the measurement-overhaul plan revision (`wiki/Planning/Implementation-Plans/2026-11-18-measurement-overhaul.md`, revision item 5: "point estimate >= -3pp AND lower bound > -10pp", against a frozen reference baseline, on discriminative tasks only). The parent should confirm those are the numbers F6 ratified before the 09 amendment quotes them.

Rule, stated before any measurement:

- Hypotheses: `H0: p_new - p_ref <= -m` against `H1: p_new - p_ref > -m`, with `m = 10pp`.
- Reference: the frozen baseline arm recorded before the removal, never the previous promoted arm (no drift across successive removals).
- Test: one-sided, `alpha = 0.05`; equivalent to the lower bound of the 90% two-sided CI of the risk difference exceeding `-m`. Use a Newcombe/Miettinen-Nurminen interval; Wald is wrong near p = 0 or 1.
- Point-estimate floor: observed difference >= -3pp.
- Population: discriminative tasks only (baseline pass rate strictly between about 0.1 and 0.9). Saturated tasks must not pad the pool.
- Tiers: both conditions hold on at least 2 model tiers (a capable tier is a no-harm arm; the harness never holds a tier back).
- Efficiency leg: tokens per solved task, ratio (new / ref) with upper CI bound <= 1.00. A removal that saves nothing is not a simplification worth the risk.
- Decision: REMOVE only if accuracy NI (both conditions) AND efficiency leg hold. NI holds but efficiency does not: keep (no demonstrated benefit). Lower bound <= -m on any tier, or any per-task collapse replicated on a solo rerun: KEEP and record the harm. Interval straddles -m: UNRESOLVED, report runs needed; do not remove.

Runs needed (independent arms, one-sided `alpha = 0.05`, 80% power, true difference 0; `n = (1.6449 + 0.8416)^2 x 2 p q / m^2`):

| margin m | p = 0.1 | 0.3 | 0.5 | 0.7 | 0.9 |
|---|---|---|---|---|---|
| 3pp | 1,237 | 2,886 | 3,435 | 2,886 | 1,237 |
| 5pp | 446 | 1,039 | 1,237 | 1,039 | 446 |
| 10pp | 112 | 260 | 310 | 260 | 112 |

Paired (pairs, same assumptions; uses `psi` in both variances, which is slightly conservative):

| margin m | psi 0.05 | 0.10 | 0.20 | 0.30 | 0.50 |
|---|---|---|---|---|---|
| 3pp | 344 | 687 | 1,374 | 2,061 | 3,435 |
| 5pp | 124 | 248 | 495 | 742 | 1,237 |
| 10pp | 31 | 62 | 124 | 186 | 310 |

The -3pp point-estimate floor makes the 10pp row optimistic: the rule needs both conditions, and with true difference 0 the observed difference clears -3pp only if the standard error is small. For the floor to pass with 80% probability the SE must be at most `0.03 / 0.8416 = 0.0356`. That sets the real run count for this leg:

| baseline p | independent: runs per arm | | psi | paired: pairs |
|---|---|---|---|---|
| 0.1 or 0.9 | 142 | | 0.05 | 40 |
| 0.3 or 0.7 | 331 | | 0.10 | 79 |
| 0.5 | 394 | | 0.20 | 158 |
| | | | 0.30 | 237 |
| | | | 0.50 | 394 |

So the operating budget for one removal verdict is about 400 runs per arm per tier unpaired, or about 80 to 240 pairs per tier paired at a measured `psi` of 0.1 to 0.3. That is within reach, unlike the 4,356 needed to detect +3pp. The asymmetry is the point: proving a removal harmless is cheap because the margin is wide; proving a 3pp gain is expensive.

Limits: this is a normal-approximation design, not a simulation. The gate-v2 acceptance step (A/A false-reject at most 5%, power on a planted -20pp harm) still has to run before this leg gates anything.

## Reproduce

Inline, zero tokens (`bun -e`); the inverse normal is found by bisection on a standard normal CDF:

```
za = 1.9600, zb = 0.8416, z1 = 1.6449
indep n    = (za*sqrt(2*pb*(1-pb)) + zb*sqrt(p1*(1-p1)+p2*(1-p2)))^2 / d^2
mcnemar n  = (za*sqrt(psi) + zb*sqrt(psi - d^2))^2 / d^2
NI indep n = (z1 + zb)^2 * 2*p*(1-p) / m^2
NI paired  = (z1*sqrt(psi) + zb*sqrt(psi))^2 / m^2
floor SE   = 0.03 / zb ; n = 2*p*(1-p) / SE^2  (paired: psi / SE^2)
```
