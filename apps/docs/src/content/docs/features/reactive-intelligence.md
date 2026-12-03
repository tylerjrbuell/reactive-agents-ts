---
title: Reactive Intelligence
type: explanation
mixed: true
description: >-
  Real-time entropy sensing, adaptive control, and local learning for smarter
  agent reasoning.
sidebar:
  order: 10
topic: reasoning
stability: experimental
related:
  - features/harness-control
  - guides/choosing-strategies
---

[Reactive Intelligence](/concepts/how-it-fits/#reactive-intelligence) is the [harness](/concepts/how-it-fits/#harness) layer that monitors reasoning quality in real time and takes corrective action automatically; its decision-maker is the RI controller. It is on by default; experimental — its configuration and behavior may change between minor releases. Instead of waiting for an agent to exhaust its iteration budget, the system measures entropy — a composite signal of how uncertain or unfocused the agent's reasoning is — and intervenes early.

```
  Thought → Entropy Sensor → Composite Score → Controller → Decision
              (5 sources)      (0.0 – 1.0)     (evaluate)    (act)
                                                    ↓
                                              Learning Engine
                                            (calibrate + learn)
```

## Quick Start

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withTools({ builtins: true })
  .withReactiveIntelligence()  // Entropy sensing + controller (telemetry stays off)
  .build();
```

With controller features enabled:

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({
  controller: {
    earlyStop: true,           // Stop when entropy converges
    strategySwitch: true,      // Switch strategy on flat entropy
    toolFailureRedirect: true, // Nudge after the same tool fails twice in a row
  },                           // keys you leave out keep their defaults
  telemetry: true,             // Opt in to anonymous usage data (default in config is off)
})
```

## Entropy Sensor

Every reasoning step is scored across 5 independent entropy sources. Each produces a normalized 0–1 value where **lower = more focused reasoning**.

| Source | What It Measures | Requires |
|--------|-----------------|----------|
| **Token** | Logprob distribution spread — how confident the model is in its word choices | Logprob-capable provider (Ollama, OpenAI) |
| **Structural** | Format compliance, thought density, hedging language, vocabulary diversity | Always available |
| **Semantic** | Meaning drift between consecutive thoughts (cosine similarity of embeddings) | Embedding provider |
| **Behavioral** | Tool success rate, action diversity, loop patterns, completion approach | Always available |
| **Context Pressure** | Context window utilization and compression headroom | Always available |

### Composite Score

The 5 sources are combined into a single composite score using adaptive weights. Sources that aren't available (e.g., token entropy without logprob support) are excluded and remaining weights are redistributed.

```
composite = w_token * token + w_structural * structural
          + w_semantic * semantic + w_behavioral * behavioral
          + w_context * contextPressure
```

Weights adjust based on iteration progress — early iterations weight structural/behavioral higher; later iterations weight semantic/behavioral as trajectory data accumulates.

### Trajectory Analysis

The sensor tracks entropy over time and classifies the trajectory shape:

| Shape | Pattern | Meaning |
|-------|---------|---------|
| **converging** | Scores decreasing | Agent is focusing, making progress |
| **flat** | Scores stable | Agent may be stuck in a loop |
| **diverging** | Scores increasing | Agent is becoming more uncertain |
| **v-recovery** | Drop then rise | Initial progress lost |
| **oscillating** | Alternating up/down | Unstable reasoning |

## Reactive Controller

When enabled, the controller evaluates entropy and tool results after each reasoning step and can make **three decisions**: early stop, strategy switch and tool-failure redirect. Each one has a `controller` flag. Earlier releases listed more decision types (context compression, temperature adjust, skill activate, prompt switch, tool inject, memory boost, skill reinject, human escalate); their evaluators never changed a run and were removed.

### Turning One Decision Off

Each `controller` key merges over its default on its own, so you can switch off one decision and keep the others:

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({
  controller: { earlyStop: false }, // strategy switch and tool-failure redirect stay on
})
```

The controller honors these flags for every decision it makes. Before this fix, passing any `controller` object replaced the whole default: `{ earlyStop: false }` also switched off strategy switching and the tool-failure redirect, and no controller ran at all. A config with `earlyStop`, `strategySwitch` and `contextCompression` all off composes no controller, so the tool-failure redirect does not run either unless you set `toolFailureRedirect: true`. `run-started.config` records the resolved flags as `mechanisms.reactiveController` (`{ composed, earlyStop, strategySwitch, toolFailureRedirect }`).

### Early Stop

When entropy converges (decreasing scores for 2+ consecutive iterations) and the composite score drops below the convergence threshold, the controller signals an early stop — saving iterations that would have been wasted.

```typescript
// Typical early-stop scenario:
// Iteration 3: composite 0.45, shape: converging
// Iteration 4: composite 0.32, shape: converging
// Iteration 5: composite 0.25, shape: converging ← early stop triggered
// Saved 5 iterations (maxIterations was 10)
```

Flag: `controller.earlyStop` (default `true`).

### Strategy Switch

When entropy is flat for 3+ iterations with high behavioral loop scores, the controller recommends switching from the current reasoning strategy to an alternative (e.g., ReAct to plan-execute-reflect). The switch only runs when strategy switching is enabled with `.withReasoning({ enableStrategySwitching: true })`, which is off by default.

Flag: `controller.strategySwitch` (default `true`).

### Tool-Failure Redirect

When the same tool fails in 2 or more consecutive batches, the controller nudges the model to change its approach. This signal does not depend on entropy: a model retrying a broken tool can look confident. If the model ignores the nudge and repeats the identical failing call (same tool, same arguments), a later redirect stops the run early. A batch that no longer calls the failing tool counts as a changed approach and fires nothing.

Flag: `controller.toolFailureRedirect` (default `true`; set `false` to turn it off).

### Observing Decisions

`onControllerDecision` is called for each `ReactiveDecision` event:

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({
  onControllerDecision: (decision, ctx) => {
    console.log(`iteration ${ctx.iteration}: ${decision.decision}`);
  },
})
```

The hook's type allows returning `"accept"` or `"reject"`, but the runtime does not read the return value today: the hook observes decisions, it does not override them. To prevent a decision, turn off its `controller` flag.

## Local Learning Engine

The learning engine runs after each agent execution and improves future runs through three mechanisms:

### Conformal Calibration

Entropy thresholds (what counts as "high" or "converged") are calibrated per model from historical run data. A model that naturally produces higher structural entropy gets adjusted thresholds, avoiding false positives.

Calibration data is stored in SQLite and accumulates across runs.

### Thompson Sampling Bandit

For each `(model, taskCategory)` pair, the bandit tracks which reasoning strategy performs best. Over time, it learns patterns like "plan-execute-reflect works better than ReAct for multi-tool tasks on local models."

A strategy wins a run only when the run's outcome is `success`. `partial` and `failure` count as losses. Entropy plays no part in the reward, so a strategy that fails confidently does not score a win. Before this change the reward was low mean entropy. Arm stats persisted under that rule still load and keep accumulating.

`readBanditArmStats(dbPath)` reads the learned arms for dashboards. It opens the DB read-only, so it creates no file or table and sets no pragma. It returns an empty list when the file or the `bandit_arms` table does not exist.

Task categories are classified automatically: `code-generation`, `research`, `data-analysis`, `communication`, `multi-tool`, `general`.

### Skill Synthesis

When a run succeeds with converging entropy, the learning engine may extract a reusable skill fragment — a snapshot of the configuration that worked (strategy, temperature, tool filtering mode, memory tier) for that task category. With memory and skill persistence enabled, qualifying fragments are stored as `SkillRecord` entities in SQLite. They are loaded and injected into later runs only when the skill resolver is configured, typically through `.withSkills({ paths: [...] })`; they are not automatically active in every agent. See the [Living Skills guide](/guides/agent-skills) for the full skill lifecycle.

## Telemetry

Anonymous run telemetry is **opt-in** and off by default: with no telemetry setting nothing is sent, no install ID is created and no notice prints. If you opt in, aggregate entropy data is sent to `api.reactiveagents.dev` to build model performance profiles. No prompts, outputs, API keys, or personally identifiable information is collected. See [Telemetry](/telemetry/) for the full inventory.

Each report contains:
- Install ID (random UUID, no PII)
- Model ID and tier
- Strategy used and whether switching occurred
- Entropy trace (composite scores per iteration)
- Outcome (success/partial/failure) and termination reason
- Token count and duration

### Opting In

<!-- docs-skip-typecheck -->
```typescript
.withReactiveIntelligence({ telemetry: true })   // or { telemetry: { enabled: true, endpoint } }
```

Or opt in from the environment, with no code change:

```sh
REACTIVE_AGENTS_TELEMETRY=1     # or "true"
```

Opt-out always wins: `DO_NOT_TRACK=1` or `REACTIVE_AGENTS_TELEMETRY=0` turns telemetry off even over an explicit `telemetry: true`, and an explicit `telemetry: false` beats the `REACTIVE_AGENTS_TELEMETRY=1` opt-in.

### Silencing the Notice

When you have opted in to telemetry, a one-time "Reactive Intelligence" notice prints at the start of the first run in a process. Three independent ways to silence just the notice (telemetry keeps running):

```typescript
import { ReactiveAgents } from 'reactive-agents'

const agent = await ReactiveAgents.create()
    .withProvider('anthropic')
    .withReactiveIntelligence({ notice: false })
    .build()
```

```sh
# Silences every framework notice, not just this one
REACTIVE_AGENTS_SUPPRESS_NOTICES=1
```

Or dismiss programmatically at runtime via the `NoticesManager` (`@reactive-agents/observability`): `noticesManager.dismiss("telemetry-enabled")`.

## Dashboard Integration

When both `.withObservability()` and `.withReactiveIntelligence()` are enabled, the metrics dashboard includes a **Reasoning Signal** section:

```
🧠 Reasoning Signal
├─ Grade: B (good)     Signal: converging ↘
├─ Summary: Agent focused efficiently across 4 iterations
├─ Efficiency: 1,471 tokens per 1% entropy reduction
├─ Sources: structural 62% | behavioral 38%
├─ Trace: ████▓▒░  0.65 → 0.52 → 0.38 → 0.25
└─ Tip: Entropy converged — consider enabling earlyStop
```

The grade (A–F) is based on convergence quality and mean entropy. Actionable recommendations appear based on the signal pattern.

## EventBus Integration

Entropy scoring is event-driven. All reasoning strategies publish `ReasoningStepCompleted` events, and the entropy subscriber scores them automatically. This means entropy data is available for every strategy — including plan-execute-reflect, which has its own execution loop separate from the kernel runner.

Key events:
- `EntropyScored` — fired after each thought is scored (composite, sources, trajectory)
- `ReactiveDecision` — fired when the controller triggers an intervention (early-stop, switch-strategy, tool-failure-redirect)

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReactiveIntelligence({ controller: { earlyStop: true } })
  .withEvents()
  .build();

agent.subscribe("EntropyScored", (event) => {
  console.log(`Step ${event.iteration}: entropy ${event.composite.toFixed(3)} [${event.trajectory.shape}]`);
});

agent.subscribe("ReactiveDecision", (event) => {
  console.log(`Decision: ${event.decision} — ${event.reason}`);
});
```

## Configuration Reference

```typescript
interface ReactiveIntelligenceConfig {
  entropy: {
    enabled: boolean;            // Master switch (default: true)
    tokenEntropy?: boolean;      // default: true
    semanticEntropy?: boolean;   // default: true
    trajectoryTracking?: boolean; // default: true
  };
  controller: {
    earlyStop?: boolean;           // default: true
    branching?: boolean;           // default: false
    contextCompression?: boolean;  // deprecated: no effect (evaluator removed)
    strategySwitch?: boolean;      // default: true
    toolFailureRedirect?: boolean; // default: true
    causalAttribution?: boolean;   // default: false
  };                               // each key merges over its default on its own
  learning: {
    banditSelection?: boolean;   // default: true
    skillSynthesis?: boolean;    // default: true
    skillDir?: string;
  };
  telemetry?: boolean | {
    enabled: boolean;
    endpoint?: string;
  }; // default: off (opt-in) — set true or { enabled: true }, or REACTIVE_AGENTS_TELEMETRY=1
  notice?: boolean;              // default: true — show the one-time telemetry banner (printed only after you opt in)
}
```

## What's Next

- [Choosing a Reasoning Strategy](/guides/choosing-strategies/) — how automatic strategy switching (one of the controller's interventions) chooses a target
- [Harness Control Flow](/features/harness-control-flow/) — the mechanics feeding the entropy sensor
- [Local Model Performance](/features/local-model-performance/) — where entropy-driven interventions matter most
- [Interaction Modes](/features/interaction/) — the `human-escalate` decision pauses a run through this layer
