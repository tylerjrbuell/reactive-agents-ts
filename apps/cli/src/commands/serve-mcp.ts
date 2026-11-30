// File: apps/cli/src/commands/serve-mcp.ts
//
// `rax serve --protocol mcp`: serve one agent to MCP hosts (Claude Code,
// Claude Desktop, Cursor, Codex) as a single `run_agent` tool.
//
// - HTTP: `agent.serveMCP()` (streamable HTTP through `secureServe`).
// - stdio: `createAgentMcpServer` + `StdioServerTransport`. stdout is the
//   protocol channel, so everything else this process prints goes to stderr.

import { Writable } from "node:stream";
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAgentMcpServer, type AgentExecutor } from "@reactive-agents/mcp-server";
import type { AgentResult, ReactiveAgent } from "@reactive-agents/runtime";
import { fail, info, kv, muted, success } from "../ui.js";

/** How `rax serve --protocol mcp` was started, for the banner and the host config snippet. */
export interface ServeMcpTarget {
  /** Server and tool title, also the key in the host config snippet. */
  readonly name: string;
  /** Port to bind (HTTP only). */
  readonly port: number;
  /** The `rax serve` arguments, replayed in the stdio host config snippet. */
  readonly argv: readonly string[];
}

/**
 * Same wording as `agent.serveMCP()`'s default tool description
 * (`defaultMcpDescription` in the runtime's serve facade, not exported).
 */
const toolDescription = (name: string): string =>
  `Runs the ${name} agent on a task and returns its answer. Pass the task in plain language as \`input\`.`;

/**
 * Same message as the runtime's `declineMessage` (not exported), so a stdio
 * host and an HTTP host see the same text for a `success: false` run.
 */
function declineText(result: RunOutcome): string {
  if (result.error) return result.error;
  if (result.abstention) return `Agent declined to complete the task: ${result.abstention.reason}`;
  return result.output.length > 0 ? result.output : "Agent declined to complete the task";
}

/** The fields of a run result the MCP executor reads. */
export type RunOutcome = Pick<AgentResult, "success" | "output" | "error" | "abstention">;

/** The `run_agent` executor for the stdio server: input text only, no transport data. */
export function agentExecutor(agent: { readonly run: (input: string) => Promise<RunOutcome> }): AgentExecutor {
  return async (input) => {
    const result = await agent.run(input);
    return result.success
      ? { output: result.output, success: true }
      : { output: declineText(result), success: false };
  };
}

/**
 * The stdio host config arguments: the same `rax serve` arguments, with
 * `--agent` made absolute because hosts spawn the command from their own cwd.
 */
export function stdioHostArgs(argv: readonly string[], cwd: string = process.cwd()): string[] {
  const args = ["serve", ...argv];
  const agentAt = args.indexOf("--agent");
  const agentPath = agentAt >= 0 ? args[agentAt + 1] : undefined;
  if (agentPath !== undefined) args[agentAt + 1] = resolve(cwd, agentPath);
  return args;
}

/**
 * Make stdout carry protocol messages only. `console.log`/`info`/`debug` and
 * every other `process.stdout.write` go to stderr from here on; the returned
 * stream writes to the real stdout and is handed to the stdio transport.
 * Covers the agent's own output (status renderer, logs) and `rax`'s banners.
 */
export function reserveStdoutForProtocol(): Writable {
  const protocolWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  // Bun's console writes natively, not through process.stdout.write.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      protocolWrite(chunk, (err) => callback(err ?? null));
    },
  });
}

/** Run `fn` once on SIGINT, SIGTERM or (stdio) the host closing stdin, then exit 0. */
function onShutdown(fn: () => Promise<void>, watchStdin: boolean): void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    fn().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (watchStdin) {
    process.stdin.on("end", stop);
    process.stdin.on("close", stop);
  }
}

/**
 * Serve over streamable HTTP via `agent.serveMCP()`. `RA_MCP_HOST` sets the
 * bind address and `RA_MCP_TOKEN` a static bearer token (required for a
 * non-loopback bind). OAuth needs the programmatic `agent.serveMCP()` API.
 */
export async function serveMcpHttp(agent: ReactiveAgent, target: ServeMcpTarget): Promise<void> {
  const hostname = process.env.RA_MCP_HOST;
  const token = process.env.RA_MCP_TOKEN;
  let handle: Awaited<ReturnType<ReactiveAgent["serveMCP"]>>;
  try {
    handle = await agent.serveMCP({ port: target.port, hostname, token, name: target.name });
  } catch (err) {
    console.error(fail(`Failed to start MCP server: ${err}`));
    process.exit(1);
  }

  const server: Record<string, unknown> = { url: handle.url };
  // Never print the token itself: the snippet names where it goes.
  if (token) server.headers = { Authorization: "Bearer <RA_MCP_TOKEN>" };
  console.log("");
  console.log(success(`MCP server listening on ${handle.url}`));
  console.log("");
  console.log("Add to your MCP host config:");
  console.log(`  ${JSON.stringify({ mcpServers: { [target.name]: server } })}`);
  console.log(muted("\nUse Ctrl+C to stop"));

  onShutdown(async () => {
    console.log(info("Shutting down MCP server..."));
    await handle.stop();
    await agent.dispose();
  }, false);
}

/**
 * Serve over stdio: the host spawns `rax serve --protocol mcp --transport stdio`
 * and talks JSON-RPC on stdin/stdout. Call {@link reserveStdoutForProtocol}
 * before building the agent and pass its stream here.
 */
export async function serveMcpStdio(agent: ReactiveAgent, target: ServeMcpTarget, protocolOut: Writable): Promise<void> {
  const handle = createAgentMcpServer({
    name: target.name,
    description: toolDescription(target.name),
    executor: agentExecutor(agent),
  });
  try {
    await handle.connect(new StdioServerTransport(process.stdin, protocolOut));
  } catch (err) {
    console.error(fail(`Failed to start MCP stdio server: ${err}`));
    process.exit(1);
  }

  const snippet = { mcpServers: { [target.name]: { command: "rax", args: stdioHostArgs(target.argv) } } };
  console.error(success(`MCP stdio server ready: ${target.name}`));
  console.error(kv("Host config", JSON.stringify(snippet)));

  onShutdown(async () => {
    await handle.close();
    await agent.dispose();
  }, true);
}
