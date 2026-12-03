# foundations/

The builder patterns every Reactive Agents developer needs. Start with 01.

Every example here runs with no API key, on the test provider. Run each command from the repo root.

| #   | Run                                                                      | Shows                                                        |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------ |
| 01  | `bun run apps/examples/src/foundations/01-simple-agent.ts`               | Build an agent, run one task, read the result                |
| 02  | `bun run apps/examples/src/foundations/02-lifecycle-hooks.ts`            | `.withHook()`: before/after hooks on lifecycle phases        |
| 03  | `bun run apps/examples/src/foundations/03-multi-turn-memory.ts`          | `.withMemory()`: SQLite memory kept across three runs        |
| 04  | `bun run apps/examples/src/foundations/04-agent-composition.ts`          | `.withAgentTool()`: delegate to a second agent as a tool     |
| F5  | `bun run apps/examples/src/foundations/05-agent-config.ts`               | Agent config as JSON: `toConfig()`, `fromJSON()`             |
| F6  | `bun run apps/examples/src/foundations/06-composition.ts`                | `agentFn()`, `pipe()`, `parallel()`, `race()`                |
| F7  | `bun run apps/examples/src/foundations/07-cross-session-skill-recall.ts` | `.withSkillPersistence()`: a skill survives across sessions  |
| F8  | `bun run apps/examples/src/foundations/08-config-surfaces.ts`            | Budget, timeout, retry, documents and other builder settings |
| F9  | `bun run apps/examples/src/foundations/09-structured-output.ts`          | `.withOutputSchema()`: typed structured output               |

Run all: `bun run apps/examples/index.ts --offline --filter foundations`
