---
title: Harness Control Flow
type: explanation
description: >-
  How Reactive Intelligence's entropy sensor, RI controller, and calibration
  system work together inside the harness to guide agent reasoning.
sidebar:
  order: 11
topic: reasoning
related:
  - features/harness-control
  - reference/harness-tags
---

The harness control flow is the real-time feedback loop that monitors and steers agent reasoning. It is how [Reactive Intelligence](/concepts/how-it-fits/#reactive-intelligence), one layer of the [harness](/concepts/how-it-fits/#harness), watches a run and intervenes. It connects three systems — the **entropy sensor**, the **RI controller**, and the **calibration store** — into a single evaluation pipeline that runs after every kernel [iteration](/concepts/how-it-fits/#iteration).

```
  Kernel iteration → Entropy Sensor → Score History → Controller → Decisions
                   (5 sources)                    (10 evaluators)
                       ↓                               ↓
                 Calibration Store ←─── Learning Engine
                 (conformal thresholds)
```

## Pipeline Overview

After each iteration (think, act, observe), the **reactive observer** (`reactive-observer.ts`) runs two steps:

1. **Entropy scoring** — the latest thought is scored across 5 sources (token, structural, semantic, behavioral, context pressure). The composite score and trajectory are appended to `entropyHistory`.

2. **Controller evaluation** — the controller receives the full entropy history and calibrated thresholds, then runs 10 decision evaluators to determine whether action is needed.

Reactive Intelligence is on by default; experimental — its configuration and behavior may change between minor releases. Tune it with `.withReactiveIntelligence({...})` (see [Configuration](#configuration)).

## Calibration Flow

The controller's decision quality depends on accurate thresholds. Without calibration, the system uses hardcoded defaults (convergence: 0.4, high-entropy: 0.8). With calibration data, thresholds adapt to each model's actual entropy distribution.

### How Calibrated Thresholds Reach the Controller

1. At each controller evaluation, the observer calls `EntropySensorService.getCalibration(modelId)`.
2. The sensor loads stored calibration from the `CalibrationStore` (SQLite-backed).
3. If calibration data exists (≥20 samples), the stored conformal thresholds are used. Otherwise, uncalibrated defaults are returned.
4. The controller evaluators use these thresholds for their decisions.

<!-- docs-skip-typecheck -->
```typescript
// Automatic — no user code needed
// The observer loads calibration before every controller evaluation:
const calibration = await sensor.getCalibration(modelId);
// → { highEntropyThreshold: 0.72, convergenceThreshold: 0.35, calibrated: true, sampleCount: 25 }
```

### Persistent Calibration

By default, the calibration store uses an in-memory SQLite database. To persist calibration across runs:

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({
  calibrationDbPath: "./data/calibration.sqlite",
  controller: { earlyStop: true },
})
```

Calibration data accumulates across agent runs, producing more accurate thresholds over time.

### Drift Detection

When a model's entropy distribution shifts significantly, the system detects **calibration drift** by comparing recent scores against the overall mean (±2σ). When drift is detected:

- A `CalibrationDrift` event is emitted via EventBus.
- The event includes the expected mean, observed mean, and deviation sigma.
- Downstream observers can use this to trigger recalibration or alerting.

```typescript
eventBus.subscribe("CalibrationDrift", (event) => {
  console.log(`Model ${event.modelId} drifted: expected=${event.expectedMean}, observed=${event.observedMean}`);
});
```

## Controller Evaluators

The RI controller runs 3 decision evaluators in sequence. Each one examines entropy or tool signals and may produce a decision, and each is gated by its own `controller` flag:

| Evaluator | Decision | Trigger | Flag (default) |
|-----------|----------|---------|----------------|
| **Early Stop** | `early-stop` | Entropy converging for N iterations below convergence threshold | `earlyStop` (`true`) |
| **Strategy Switch** | `switch-strategy` | Flat entropy trajectory suggesting current strategy is ineffective | `strategySwitch` (`true`) |
| **Tool-Failure Redirect** | `tool-failure-redirect` | The same tool failed in 2+ consecutive batches; a nudge first, then an early stop if the model repeats the identical failing call | `toolFailureRedirect` (`true`) |

The `controller` keys merge over their defaults one by one, so `{ earlyStop: false }` turns off only early stop. The other evaluators that earlier releases listed (compress, temperature adjust, skill activate, prompt switch, tool inject, memory boost, skill reinject, human escalate) were removed because they never changed a run.

## Decision Lifecycle

Controller decisions are:

1. **Published** as `ReactiveDecision` events on the EventBus for observability.
2. **Stored** on `KernelState.meta.controllerDecisions` for the [exit gate](/concepts/how-it-fits/#exit-gate).
3. **Accumulated** in `controllerDecisionLog` for the `pulse` meta-tool to report.

The exit gate checks for `early-stop` decisions and ends the kernel loop, potentially saving multiple iterations.

## Configuration

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({
  entropy: {
    enabled: true,
    tokenEntropy: true,       // Requires logprob-capable provider
    semanticEntropy: true,    // Requires embedding provider
    trajectoryTracking: true, // Track entropy shape over time
  },
  controller: {
    earlyStop: true,          // Stop when entropy converges
    strategySwitch: true,     // Switch strategy on flat entropy
    toolFailureRedirect: true, // Nudge after repeated failures of one tool
  },
  calibrationDbPath: "./data/calibration.sqlite",
})
```

`controller.contextCompression` is deprecated and has no effect of its own: the evaluator behind it was removed. Context pressure is handled by auto-checkpointing (see [Local Model Performance](/features/local-model-performance/)).

## Related

- [Reactive Intelligence](/features/reactive-intelligence/) — Full entropy sensor and learning engine documentation
- [Observability](/features/observability/) — EventBus tracing and structured logging
