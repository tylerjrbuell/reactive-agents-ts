# tools/

Built-in tools, tools added at run time, tool-call repair, and MCP (Model Context Protocol) servers.

Run each command from the repo root. **No key** means the example is in the offline suite and runs
on the test provider.

| #   | Run                                                              | Shows                                             | No key |
| --- | ---------------------------------------------------------------- | ------------------------------------------------- | ------ |
| 05  | `bun run apps/examples/src/tools/05-builtin-tools.ts`            | The built-in tools (file read/write, code execution and others) | ✅ |
| T7  | `bun run apps/examples/src/tools/dynamic-registration.ts`        | `agent.registerTool()` / `agent.unregisterTool()` on a running agent | ✅ |
| T8  | `bun run apps/examples/src/tools/healing-malformed-tool-call.ts` | How a malformed tool call is repaired             | ✅     |
| 06  | `bun run apps/examples/src/tools/06-mcp-filesystem.ts`           | `.withMCP()`: an MCP filesystem server over stdio | Test mode with no key; real run needs `ANTHROPIC_API_KEY` |
| 07  | `bun run apps/examples/src/tools/07-mcp-github.ts`               | `.withMCP()`: the MCP GitHub server               | Test mode with no key; real run needs `ANTHROPIC_API_KEY` and `GITHUB_PERSONAL_ACCESS_TOKEN` |
| T9  | `bun run apps/examples/src/tools/T9-mcp-oauth.ts`                | A remote MCP server behind OAuth 2.1 (`client_credentials`) | Test mode with no key; real run needs `ANTHROPIC_API_KEY` and the `MCP_OAUTH_*` settings |

In test mode the MCP examples (06, 07, T9) use a scripted reply and do not start or reach the MCP
server. Each file's header comment lists the setup for a real run.

Run the offline ones: `bun run apps/examples/index.ts --offline --filter tools`
