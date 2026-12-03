# multi-agent/

The Agent-to-Agent (A2A) protocol and sub-agents created at run time.

Both examples run with no API key, on the test provider. Run each command from the repo root.

| #   | Run                                                            | Shows                                                                          |
| --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 08  | `bun run apps/examples/src/multi-agent/08-a2a-protocol.ts`     | Two agents talk over A2A JSON-RPC: discovery, task delegation, result. Starts a local HTTP server with `Bun.serve()` |
| 10  | `bun run apps/examples/src/multi-agent/10-dynamic-spawning.ts` | A parent agent creates specialist sub-agents at run time with the `spawn-agent` tool |

Run both: `bun run apps/examples/index.ts --offline --filter multi-agent`
