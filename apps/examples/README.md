# Reactive Agents — Example Suite

Runnable examples for each part of the framework, grouped by folder under `src/`. Each example
exports a `run()` function for the suite runner (`index.ts`) and also runs on its own with `bun run`.

**Most examples need no API key.** With no key set they use the built-in `test` provider, which
returns scripted replies, so you can read the code and watch it run before you sign up for anything.
Set a key to see the same code call a real model.

## Quick Start

From the repo root, after `bun install`:

```bash
# Your first agent (no API key needed):
bun run apps/examples/src/foundations/01-simple-agent.ts

# Every example that runs offline, on the test provider:
bun run apps/examples/index.ts --offline

# One folder:
bun run apps/examples/index.ts --offline --filter trust
```

### Live mode (with an API key)

An example run on its own switches from the test provider to Anthropic when `ANTHROPIC_API_KEY` is
set:

```bash
ANTHROPIC_API_KEY=sk-ant-... bun run apps/examples/src/foundations/01-simple-agent.ts
```

Or keep the key in a file. Bun loads `.env` from the directory you run in, and `.env` is gitignored:

```bash
cd apps/examples
cp .env.example .env      # then set ANTHROPIC_API_KEY in .env
bun run src/foundations/01-simple-agent.ts
```

The suite runner picks its model differently. `bun run apps/examples/index.ts` without `--offline`
runs every example against the provider and model in `DEFAULT_PROVIDER` and `DEFAULT_MODEL`
(default: a local Ollama with `cogito:14b`). For another provider, set both and that provider's key:

```bash
DEFAULT_PROVIDER=anthropic DEFAULT_MODEL=claude-sonnet-4-6 bun run apps/examples/index.ts
```

## All examples

Run each command from the repo root. **No key** means the example is part of the offline suite: it
runs on the test provider with no API key and no network. The other rows say what they need; where
a row says "test mode with no key", the file falls back to scripted replies and skips the external
service.

### foundations — start here

| #   | Run                                                                    | Shows                                                         | No key |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------- | ------ |
| 01  | `bun run apps/examples/src/foundations/01-simple-agent.ts`             | Build an agent, run one task, read the result                 | ✅     |
| 02  | `bun run apps/examples/src/foundations/02-lifecycle-hooks.ts`          | `.withHook()`: before/after hooks on lifecycle phases         | ✅     |
| 03  | `bun run apps/examples/src/foundations/03-multi-turn-memory.ts`        | `.withMemory()`: memory kept between runs (SQLite)            | ✅     |
| 04  | `bun run apps/examples/src/foundations/04-agent-composition.ts`        | `.withAgentTool()`: one agent used as another agent's tool    | ✅     |
| F5  | `bun run apps/examples/src/foundations/05-agent-config.ts`             | Agent config as JSON: `toConfig()`, `fromJSON()`              | ✅     |
| F6  | `bun run apps/examples/src/foundations/06-composition.ts`              | `agentFn()`, `pipe()`, `parallel()`, `race()`                 | ✅     |
| F7  | `bun run apps/examples/src/foundations/07-cross-session-skill-recall.ts` | `.withSkillPersistence()`: a skill survives across sessions | ✅     |
| F8  | `bun run apps/examples/src/foundations/08-config-surfaces.ts`          | Budget, timeout, retry, documents and other builder settings  | ✅     |
| F9  | `bun run apps/examples/src/foundations/09-structured-output.ts`        | `.withOutputSchema()`: typed structured output                | ✅     |

### tools

| #   | Run                                                              | Shows                                               | No key |
| --- | ---------------------------------------------------------------- | --------------------------------------------------- | ------ |
| 05  | `bun run apps/examples/src/tools/05-builtin-tools.ts`            | The built-in tools                                  | ✅     |
| T7  | `bun run apps/examples/src/tools/dynamic-registration.ts`        | Add and remove tools on a running agent             | ✅     |
| T8  | `bun run apps/examples/src/tools/healing-malformed-tool-call.ts` | How a malformed tool call is repaired               | ✅     |
| 06  | `bun run apps/examples/src/tools/06-mcp-filesystem.ts`           | `.withMCP()`: an MCP filesystem server over stdio   | Test mode with no key; real run needs `ANTHROPIC_API_KEY` |
| 07  | `bun run apps/examples/src/tools/07-mcp-github.ts`               | `.withMCP()`: the MCP GitHub server                 | Test mode with no key; real run needs `ANTHROPIC_API_KEY` and `GITHUB_PERSONAL_ACCESS_TOKEN` |
| T9  | `bun run apps/examples/src/tools/T9-mcp-oauth.ts`                | A remote MCP server behind OAuth 2.1                | Test mode with no key; real run needs `ANTHROPIC_API_KEY` and the `MCP_OAUTH_*` settings |

### multi-agent

| #   | Run                                                            | Shows                                            | No key |
| --- | -------------------------------------------------------------- | ------------------------------------------------ | ------ |
| 08  | `bun run apps/examples/src/multi-agent/08-a2a-protocol.ts`     | Two agents talk over the A2A protocol            | ✅     |
| 10  | `bun run apps/examples/src/multi-agent/10-dynamic-spawning.ts` | A parent agent spawns sub-agents at run time     | ✅     |

### trust

| #   | Run                                                  | Shows                                                    | No key |
| --- | ---------------------------------------------------- | -------------------------------------------------------- | ------ |
| 11  | `bun run apps/examples/src/trust/11-identity.ts`     | Ed25519 certificates, roles, delegation (no model call)  | Not in the offline suite; makes no model call |
| 12  | `bun run apps/examples/src/trust/12-guardrails.ts`   | Behavioral contracts and the kill switch                 | ✅     |
| 13  | `bun run apps/examples/src/trust/13-verification.ts` | `.withVerification()`: checking an answer's claims       | ✅     |

### advanced

| #   | Run                                                                 | Shows                                                              | No key |
| --- | ------------------------------------------------------------------- | ------------------------------------------------------------------ | ------ |
| 14  | `bun run apps/examples/src/advanced/14-cost-tracking.ts`            | Cost tracking and budget limits                                    | ✅     |
| 15  | `bun run apps/examples/src/advanced/15-prompt-experiments.ts`       | Prompt A/B experiments (no model call)                             | ✅     |
| 16  | `bun run apps/examples/src/advanced/16-eval-framework.ts`           | Scoring agent output with the eval framework                       | ✅     |
| 17  | `bun run apps/examples/src/advanced/17-observability.ts`            | Live logs, a metrics summary, JSONL export                         | ✅     |
| 18  | `bun run apps/examples/src/advanced/18-self-improvement.ts`         | A second run learns from the first run's outcome                   | ✅     |
| A20 | `bun run apps/examples/src/advanced/20-compose-harness.ts`          | `.withHarness()`: observe and change what the kernel sends         | ✅     |
| A21 | `bun run apps/examples/src/advanced/snapshot-replay-determinism.ts` | Snapshot a recorded run, replay it, diff the two                   | ✅     |
| A22 | `bun run apps/examples/src/advanced/durable-hitl.ts`                | An approval gate that pauses a run and survives a restart          | ✅     |
| A23 | `bun run apps/examples/src/advanced/diagnose-probe.ts`              | The `rax-diagnose` functions called from code                      | ✅     |
| A24 | `bun run apps/examples/src/advanced/event-bus-subscribe.ts`         | `agent.subscribe()`: typed event subscription                      | ✅     |
| AX2 | `bun run apps/examples/src/advanced/killswitch-toggle.ts`           | Each of the five killswitches ending a run                         | ✅     |
| A25 | `bun run apps/examples/src/advanced/cost-governance.ts`             | Budget, watchdog, approval and timeout limits on one agent         | ✅     |
| A26 | `bun run apps/examples/src/advanced/process-model-demo.ts`          | Inspect a live run, fork it, read its receipt                      | No key, but needs a local Ollama with `qwen3:4b`; skips itself otherwise |

### reasoning

| #   | Run                                                               | Shows                                                    | No key |
| --- | ----------------------------------------------------------------- | -------------------------------------------------------- | ------ |
| 19  | `bun run apps/examples/src/reasoning/19-reasoning-strategies.ts`  | The same task on three reasoning strategies              | ✅     |
| 20  | `bun run apps/examples/src/reasoning/20-context-profiles.ts`      | Context profiles for local, mid, large, frontier models  | ✅     |
| R21 | `bun run apps/examples/src/reasoning/21-strategy-switch-live.ts`  | Turning on strategy switching and observing the decision | ✅     |

### interaction

| #   | Run                                                              | Shows                                    | No key |
| --- | ---------------------------------------------------------------- | ---------------------------------------- | ------ |
| 21  | `bun run apps/examples/src/interaction/21-interaction-modes.ts`  | Autonomy modes and the kill switch       | ✅     |

### gateway — agents that keep running

| #   | Run                                                            | Shows                                                   | No key |
| --- | -------------------------------------------------------------- | ------------------------------------------------------- | ------ |
| 22  | `bun run apps/examples/src/gateway/22-persistent-gateway.ts`   | Heartbeats, cron schedules, policies, start and stop    | ✅     |
| 25  | `bun run apps/examples/src/gateway/25-hn-gateway-monitor.ts`   | A scheduled agent that writes Hacker News digests       | ✅     |
| 26  | `bun run apps/examples/src/gateway/26-gateway-chat-mode.ts`    | Per-sender chat sessions through a messaging channel    | ✅     |

### streaming

| #   | Run                                                              | Shows                                               | No key |
| --- | ---------------------------------------------------------------- | --------------------------------------------------- | ------ |
| 23  | `bun run apps/examples/src/streaming/23-token-streaming.ts`      | `agent.runStream()`: output token by token          | ✅     |
| 24  | `bun run apps/examples/src/streaming/24-streaming-sse-server.ts` | `AgentStream.toSSE()`: a Server-Sent Events endpoint | ✅     |
| S25 | `bun run apps/examples/src/streaming/run-handle-cancel.ts`       | Cancelling a streaming run                          | ✅     |

### observe, research, messaging

| #   | Run                                                              | Shows                                                    | No key |
| --- | ---------------------------------------------------------------- | -------------------------------------------------------- | ------ |
| O29 | `bun run apps/examples/src/observe/otel-export.ts`               | OpenTelemetry export of a run's spans                    | ✅     |
| —   | `bun run apps/examples/src/observe/langfuse-export.ts`           | Sending traces to a real Langfuse project                | No model key; needs `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` |
| RS1 | `bun run apps/examples/src/research/crypto-research-agent.ts`    | A research agent on the built-in `crypto-price` tool     | ✅     |
| M28 | `bun run apps/examples/src/messaging/signal-telegram-hub.ts`     | An agent that answers Signal and Telegram messages       | Test mode with no key; real run needs `ANTHROPIC_API_KEY`, Docker and the accounts in [messaging/README.md](src/messaging/README.md) |
| —   | `bun run apps/examples/src/messaging/telegram-routes.ts`         | A Telegram bot where the owner gets more tools than other senders | Needs `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID` and a model (a provider key or local Ollama) |

### demos — larger programs

See [src/demos/README.md](src/demos/README.md) for what each needs.

| #   | Run                                                                 | Shows                                                         | No key |
| --- | ------------------------------------------------------------------- | ------------------------------------------------------------- | ------ |
| D1  | `bun run apps/examples/src/demos/island-sim/index.ts`               | A browser simulation with agents inside a deterministic engine | ✅     |
| —   | `bun run apps/examples/src/demos/canonical-chat-session.ts`         | Multi-turn chat with `agent.session()`                        | Test provider with no key |
| —   | `npx tsc -p apps/examples/tsconfig.node.json && node apps/examples/dist-node/demos/canonical-chat-session-node.js` | The same chat session on Node.js | Needs `ANTHROPIC_API_KEY` |
| —   | `LOCAL_MODEL=gemma4:e4b bun run apps/examples/src/demos/durable-resume.ts` | A stopped run resumed from its checkpoint              | No key, needs local Ollama |
| —   | `bun run apps/examples/src/demos/halopedia-agent.ts`                | An interactive research chat agent with custom tools          | No key, needs local Ollama with `gemma4` and network |
| —   | `bun run apps/examples/src/demos/local-vs-frontier.ts`              | One builder on a local model and on a hosted model            | Needs local Ollama and `ANTHROPIC_API_KEY` |

### integrations — guides, not scripts

Markdown walkthroughs with code to paste into your own app:
[Next.js App Router streaming](src/integrations/25-nextjs-streaming.md),
[Hono agent API](src/integrations/26-hono-agent-api.md),
[Express middleware](src/integrations/27-express-middleware.md).

## The suite runner

`index.ts` is the registry. `#` in the tables above is each example's id there.

```bash
bun run apps/examples/index.ts --offline                  # everything marked ✅ above
bun run apps/examples/index.ts --offline --filter tools   # one folder
```

The runner also executes six files from [`internal/`](internal/README.md). They are not examples:
each one describes a feature that does not exist yet and is expected to fail (the runner's summary
counts them as `xfail`). `internal/` also holds maintainer probes. Nothing in `internal/` is meant
to be copied into an application.
