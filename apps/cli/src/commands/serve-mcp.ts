// File: apps/cli/src/commands/serve-mcp.ts
//
// `rax serve --protocol mcp`: serve one agent to MCP hosts (Claude Code,
// Claude Desktop, Cursor, Codex) as a single `run_agent` tool.
//
// Both transports go through `agent.serveMCP()`, so the tool executor, the
// decline message and the default tool description live in the runtime only.
// - HTTP: streamable HTTP through `secureServe`.
// - stdio: stdout is the protocol channel, so everything else this process
//   prints goes to stderr.

import { Writable } from "node:stream";
import { resolve } from "node:path";
import type { ReactiveAgent, ServeMcpHandle, ServeMcpStdioHandle } from "@reactive-agents/runtime";
import { exitUsageError } from "../process-contract.js";
import { fail, info, kv, muted, success } from "../ui.js";

/** How `rax serve --protocol mcp` was started, for the banner and the host config snippet. */
export interface ServeMcpTarget {
  /** Server and tool title, also the key in the host config snippet. */
  readonly name: string;
  /** Port to bind (HTTP only). */
  readonly port: number;
  /** The `rax serve` arguments, replayed in the stdio host config snippet. */
  readonly argv: readonly string[];
  /** `--response-format`: how a successful run's text block renders (runtime default: text). */
  readonly responseFormat?: "text" | "json";
  /** `--run-timeout-ms`: wall-clock budget per run (runtime default: 5 minutes). */
  readonly runTimeoutMs?: number;
  /** `--steering`: list the opt-in `steer_run` tool (runtime default: off). */
  readonly steering?: boolean;
  /** `--allow-unauthenticated-steering`: the user accepted an open steering endpoint over HTTP. */
  readonly allowUnauthenticatedSteering?: boolean;
}

/**
 * The one read of `RA_MCP_TOKEN`: the static bearer token, or `undefined` when
 * unset or empty. The steering refusal, the server token and the host config
 * snippet all use this value.
 */
export function resolveMcpToken(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const token = env.RA_MCP_TOKEN;
  return token === undefined || token === "" ? undefined : token;
}

/** The `serveMCP` options both transports share, from the optional `rax serve` flags. */
export function mcpRunOptions(target: ServeMcpTarget): {
  responseFormat?: "text" | "json";
  runTimeoutMs?: number;
  steering?: boolean;
  allowUnauthenticatedSteering?: boolean;
} {
  return {
    ...(target.steering === true ? { steering: true } : {}),
    ...(target.steering === true && target.allowUnauthenticatedSteering === true ? { allowUnauthenticatedSteering: true } : {}),
    ...(target.responseFormat !== undefined ? { responseFormat: target.responseFormat } : {}),
    ...(target.runTimeoutMs !== undefined ? { runTimeoutMs: target.runTimeoutMs } : {}),
  };
}

/** Wildcard bind addresses: they have no hostname clients use, so `Host` checks need an explicit list. */
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

/**
 * Parse `RA_MCP_ALLOWED_HOSTS` (comma-separated hostnames accepted in the
 * `Host` header). Blank entries are dropped; an unset or empty value is
 * `undefined`, so the runtime's default (from the bind address) applies.
 */
export function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  const hosts = (raw ?? "").split(",").map((h) => h.trim()).filter((h) => h.length > 0);
  return hosts.length > 0 ? hosts : undefined;
}

/**
 * Why an `RA_MCP_ALLOWED_HOSTS` entry is refused, or `undefined` when it is a
 * hostname. Mirrors the MCP server's own rule so a bad entry exits 2 before
 * the agent is built: no port (`host:8080`, `[::1]:80`), IPv6 bracketed or bare.
 */
export function allowedHostProblem(entry: string): string | undefined {
  const bracketed = entry.startsWith("[");
  const colons = entry.split(":").length - 1;
  const why = `RA_MCP_ALLOWED_HOSTS entry ${JSON.stringify(entry)} is not a hostname`;
  if (bracketed ? !entry.endsWith("]") : colons === 1) return `${why}: drop the port (Host checks compare hostnames only).`;
  try {
    new URL(`http://${bracketed || colons === 0 ? entry : `[${entry}]`}`);
    return undefined;
  } catch {
    return `${why}.`;
  }
}

/**
 * The URL to print for a server bound to `handle.url`. A wildcard bind
 * (`0.0.0.0`, `::`) has no address clients use, and the server's Host check
 * refuses it, so the first allowed host stands in.
 */
export function clientUrl(url: string, hostname: string | undefined, allowedHosts: readonly string[] | undefined): string {
  const first = allowedHosts?.[0];
  if (hostname === undefined || !WILDCARD_HOSTS.has(hostname) || first === undefined) return url;
  const u = new URL(url);
  u.hostname = first.includes(":") && !first.startsWith("[") ? `[${first}]` : first;
  return u.toString();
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
 * bind address, `RA_MCP_TOKEN` a static bearer token (required for a
 * non-loopback bind) and `RA_MCP_ALLOWED_HOSTS` the hostnames accepted in the
 * `Host` header (required for a wildcard bind such as `0.0.0.0`; a missing
 * list exits 2). `rax serve` has no OAuth flags: for remote access, use
 * `RA_MCP_TOKEN` behind a TLS-terminating proxy, or OAuth resource-server mode
 * from code via `agent.serveMCP({ oauth })`.
 */
export async function serveMcpHttp(agent: ReactiveAgent, target: ServeMcpTarget): Promise<void> {
  const hostname = process.env.RA_MCP_HOST;
  const token = resolveMcpToken();
  const allowedHosts = parseAllowedHosts(process.env.RA_MCP_ALLOWED_HOSTS);
  if (hostname !== undefined && WILDCARD_HOSTS.has(hostname) && allowedHosts === undefined) {
    await agent.dispose();
    exitUsageError(
      `RA_MCP_HOST=${hostname} needs RA_MCP_ALLOWED_HOSTS: the comma-separated hostnames clients use to reach this server (DNS-rebinding protection).`,
      "Example: RA_MCP_ALLOWED_HOSTS=agents.example.com,10.0.0.5",
    );
  }
  const badHost = allowedHosts?.map(allowedHostProblem).find((p) => p !== undefined);
  if (badHost !== undefined) {
    await agent.dispose();
    exitUsageError(badHost, "Example: RA_MCP_ALLOWED_HOSTS=agents.example.com,10.0.0.5,[::1]");
  }
  let handle: ServeMcpHandle;
  try {
    handle = await agent.serveMCP({ port: target.port, hostname, token, name: target.name, allowedHosts, ...mcpRunOptions(target) });
  } catch (err) {
    console.error(fail(`Failed to start MCP server: ${err}`));
    process.exit(1);
  }

  const url = clientUrl(handle.url, hostname, allowedHosts);
  const server: Record<string, unknown> = { url };
  // Never print the token itself: the snippet names where it goes.
  if (token) server.headers = { Authorization: "Bearer <RA_MCP_TOKEN>" };
  console.log("");
  console.log(success(`MCP server listening on ${url}`));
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
  let handle: ServeMcpStdioHandle;
  try {
    handle = await agent.serveMCP({ transport: "stdio", name: target.name, stdout: protocolOut, ...mcpRunOptions(target) });
  } catch (err) {
    console.error(fail(`Failed to start MCP stdio server: ${err}`));
    process.exit(1);
  }

  const snippet = { mcpServers: { [target.name]: { command: "rax", args: stdioHostArgs(target.argv) } } };
  console.error(success(`MCP stdio server ready: ${target.name}`));
  console.error(kv("Host config", JSON.stringify(snippet)));

  onShutdown(async () => {
    await handle.stop();
    await agent.dispose();
  }, true);
}
