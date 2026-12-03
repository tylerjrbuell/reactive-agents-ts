# messaging/

Agents that receive and answer messages on Signal and Telegram. Run each command from the repo root.

| File | Shows | Needs | Run |
| --- | --- | --- | --- |
| [signal-telegram-hub.ts](signal-telegram-hub.ts) | A persistent agent that answers Signal and Telegram messages through MCP servers | Test mode with no key; a real run needs `ANTHROPIC_API_KEY`, Docker, a Signal number and a Telegram session (below) | `bun run apps/examples/src/messaging/signal-telegram-hub.ts` |
| [telegram-routes.ts](telegram-routes.ts) | One Telegram bot behind `.withChannels({ routes })`: the owner gets every tool, other allowed senders a read-only subset | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID`, and a model (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or a local Ollama) | `bun run apps/examples/src/messaging/telegram-routes.ts` |

## signal-telegram-hub.ts

A persistent autonomous agent that monitors both Signal and Telegram for incoming messages, responds intelligently, and respects rate/budget limits.

### How It Works

1. **MCP servers** for Signal (signal-cli) and Telegram (Telethon) run in hardened Docker containers
2. **Gateway heartbeat** fires every 15 seconds to check for new messages
3. **Agent uses MCP tools** (`signal/receive_message`, `telegram/send_message`) to interact
4. **Policy engine** enforces daily token budget and hourly rate limits
5. **Guardrails** check inbound messages for prompt injection before the LLM sees them

### Prerequisites

1. Docker installed and running
2. Signal phone number registered:
   ```bash
   ./docker/signal-mcp/register.sh +1234567890
   ```
3. Telegram session generated:
   ```bash
   ./docker/telegram-session.sh
   ```
4. Environment variables set:
   ```bash
   export ANTHROPIC_API_KEY=sk-ant-...
   export SIGNAL_PHONE_NUMBER=+1234567890
   # .env.telegram must exist with TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION_STRING
   ```

### Run

```bash
# Live mode (requires Docker + accounts)
ANTHROPIC_API_KEY=sk-ant-... SIGNAL_PHONE_NUMBER=+1234567890 \
  bun run apps/examples/src/messaging/signal-telegram-hub.ts

# Test mode (no Docker needed)
bun run apps/examples/src/messaging/signal-telegram-hub.ts
```

### Security

- Docker containers run as non-root with all capabilities dropped
- Secrets are passed via `--env-file`, never through tool arguments
- Memory limited to 128MB per container
- Guardrails scan inbound messages for injection attacks
- Kill switch enables emergency shutdown
