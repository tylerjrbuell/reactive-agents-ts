# interaction/

Autonomy modes: how much human supervision an agent runs under.

Runs with no API key, on the test provider. Run the command from the repo root.

| #   | Run                                                             | Shows                                                                                                   |
| --- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 21  | `bun run apps/examples/src/interaction/21-interaction-modes.ts` | Default autonomous mode, direct `createInteractionLayer()` / `InteractionManager` use, `.withKillSwitch()`, and a fully supervised setup |

For an approval gate that pauses a run until a person approves a tool call, see
[`../advanced/durable-hitl.ts`](../advanced/durable-hitl.ts).

Run: `bun run apps/examples/index.ts --offline --filter interaction`
