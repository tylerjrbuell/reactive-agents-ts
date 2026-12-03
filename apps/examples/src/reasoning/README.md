# reasoning/

Reasoning strategies, context profiles per model tier, and strategy switching.

Every example here runs with no API key, on the test provider. Run each command from the repo root.

| #   | Run                                                              | Shows                                                                           |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 19  | `bun run apps/examples/src/reasoning/19-reasoning-strategies.ts` | The same task solved by three strategies, with step counts compared             |
| 20  | `bun run apps/examples/src/reasoning/20-context-profiles.ts`     | Context profiles for local, mid, large and frontier models                      |
| R21 | `bun run apps/examples/src/reasoning/21-strategy-switch-live.ts` | Turning on strategy switching and observing the decision from a harness hook    |

Valid strategy names: `"reactive"`, `"plan-execute-reflect"`, `"tree-of-thought"`, `"reflexion"`, `"adaptive"`.

Run all: `bun run apps/examples/index.ts --offline --filter reasoning`
