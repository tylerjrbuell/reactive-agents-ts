# advanced/

Cost limits, evaluation, observability, harness hooks, replay, durable approval, and run control.

Run each command from the repo root. Every example here runs with no API key, on the test provider,
except A26, which needs a local Ollama model.

| #   | Run                                                                 | Shows                                                               |
| --- | ------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 14  | `bun run apps/examples/src/advanced/14-cost-tracking.ts`            | Per-task cost tracking and budget limits                            |
| 15  | `bun run apps/examples/src/advanced/15-prompt-experiments.ts`       | Prompt A/B experiments: variants, sticky assignment, outcomes (no model call) |
| 16  | `bun run apps/examples/src/advanced/16-eval-framework.ts`           | Scoring agent output across several dimensions                      |
| 17  | `bun run apps/examples/src/advanced/17-observability.ts`            | Live logs, a metrics summary, JSONL export                          |
| 18  | `bun run apps/examples/src/advanced/18-self-improvement.ts`         | A second run learns from the first run's outcome                    |
| A20 | `bun run apps/examples/src/advanced/20-compose-harness.ts`          | `.withHarness()`: observe and change what the kernel sends          |
| A21 | `bun run apps/examples/src/advanced/snapshot-replay-determinism.ts` | Snapshot a recorded run, replay it, diff the two                    |
| A22 | `bun run apps/examples/src/advanced/durable-hitl.ts`                | An approval gate that pauses a run and survives a process restart   |
| A23 | `bun run apps/examples/src/advanced/diagnose-probe.ts`              | The `rax-diagnose` functions called from code                       |
| A24 | `bun run apps/examples/src/advanced/event-bus-subscribe.ts`         | `agent.subscribe()`: typed event subscription                       |
| AX2 | `bun run apps/examples/src/advanced/killswitch-toggle.ts`           | Each of the five killswitches ending a run                          |
| A25 | `bun run apps/examples/src/advanced/cost-governance.ts`             | Budget, watchdog, approval and timeout limits on one agent          |
| A26 | `bun run apps/examples/src/advanced/process-model-demo.ts`          | `runStream().inspect()`, `agent.fork()`, `result.receipt`. Needs a local Ollama with `qwen3:4b`; skips itself otherwise |

Run the offline ones: `bun run apps/examples/index.ts --offline --filter advanced`
