import { ReactiveAgents, agentConfigToBuilder, type ReactiveAgent, type ReactiveAgentBuilder } from "@reactive-agents/runtime";
import { Either } from "effect";
import { banner, kv, success, fail, info, muted, box, warn } from "../ui.js";
import { VALID_PROVIDERS, isValidProvider, providerList, type Provider } from "../providers.js";
import { loadCliAgentFile } from "../agent-file.js";
import { exitUsageError } from "../process-contract.js";
import {
  missingProviderKeyError,
  resolveCliProviderKey,
  storedKeyNotice,
  withStoredProviderKey,
} from "../provider-keys.js";
import { reserveStdoutForProtocol, serveMcpHttp, serveMcpStdio } from "./serve-mcp.js";

const HELP = `
  Usage: rax serve [options]

  Serve an agent over A2A (default) or MCP

  Options:
    --agent <file>      Serve an agent file (Open Agent Spec or AgentConfig JSON);
                        the flags below override the file
    --protocol <name>   a2a | mcp (default: a2a). mcp serves the agent as one
                        run_agent tool to MCP hosts (Claude Code, Cursor, Codex)
    --transport <name>  http | stdio (default: http). stdio needs --protocol mcp;
                        the host spawns rax and stdout carries only MCP messages
    --port <number>     HTTP port (default: 3000 for a2a, 3001 for mcp)
    --name <string>     Agent name (default: "agent")
    --provider <name>   LLM provider: ${providerList("|")} (default: test)
    --model <string>    Model name
    --with-tools        Enable the built-in tools (files, web, code)
    --with-reasoning    Enable reasoning strategies
    --with-memory [enhanced]   Enable memory (basic by default; pass "enhanced" for tier 2)
    --help              Show this help

  Environment:
    <PROVIDER>_API_KEY          Provider key (e.g. ANTHROPIC_API_KEY); without it, the
                                key saved with \`rax keys set <provider>\` is used
    RA_A2A_HOST, RA_A2A_TOKEN   A2A bind address and static bearer token
    RA_MCP_HOST, RA_MCP_TOKEN   MCP over HTTP bind address and static bearer token
                                (a non-loopback host requires the token)
    RA_MCP_ALLOWED_HOSTS        Comma-separated hostnames accepted in the Host header;
                                required when RA_MCP_HOST is 0.0.0.0 or ::
                                rax serve has no OAuth flags: for remote access, use
                                RA_MCP_TOKEN behind a TLS-terminating proxy, or
                                OAuth from code via agent.serveMCP({ oauth })

  Exit codes:
    0 stopped by SIGINT/SIGTERM (stdio: or the host closed stdin)
    1 build or server start failed   2 usage or config error

  Examples:
    rax serve --agent helper.agent.json --port 4000
    rax serve --agent helper.agent.json --protocol mcp --transport stdio
    RA_MCP_HOST=0.0.0.0 RA_MCP_TOKEN=... RA_MCP_ALLOWED_HOSTS=agents.example.com \\
      rax serve --agent helper.agent.json --protocol mcp
`.trimEnd();

/** Wire protocol `rax serve` speaks. */
export type ServeProtocol = "a2a" | "mcp";
/** How MCP reaches the host: an HTTP endpoint, or stdin/stdout of a host-spawned process. */
export type ServeTransport = "http" | "stdio";

const PROTOCOLS: readonly ServeProtocol[] = ["a2a", "mcp"];
const TRANSPORTS: readonly ServeTransport[] = ["http", "stdio"];
const isProtocol = (v: string): v is ServeProtocol => (PROTOCOLS as readonly string[]).includes(v);
const isTransport = (v: string): v is ServeTransport => (TRANSPORTS as readonly string[]).includes(v);

/** Parsed `rax serve` flags. */
export interface ServeOptions {
  readonly protocol: ServeProtocol;
  readonly transport: ServeTransport;
  /** HTTP port; defaults to 3000 for A2A and 3001 for MCP (unused for stdio). */
  readonly port: number;
  readonly name?: string;
  readonly provider?: Provider;
  readonly model?: string;
  readonly agentPath?: string;
  readonly withTools: boolean;
  readonly withReasoning: boolean;
  readonly enableMemory: boolean;
  readonly memoryEnhanced: boolean;
}

/** Flags that take a value: a missing value is a usage error, not a silent default. */
const VALUE_FLAGS = new Set(["--port", "--name", "--provider", "--model", "--agent", "--protocol", "--transport"]);

const USAGE_HINT = "Run `rax serve --help` for usage.";

/**
 * Parse `rax serve` flags with `rax run`'s rules: an unknown option, a missing
 * value, a bad `--provider` or a bad `--port` exits 2 (process contract).
 */
export function parseServeArgs(args: readonly string[]): ServeOptions {
  let protocol: ServeProtocol = "a2a";
  let transport: ServeTransport = "http";
  let port: number | undefined;
  let name: string | undefined;
  let provider: Provider | undefined;
  let model: string | undefined;
  let agentPath: string | undefined;
  let withTools = false;
  let withReasoning = false;
  let enableMemory = false;
  let memoryEnhanced = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (VALUE_FLAGS.has(arg) && args[i + 1] === undefined) {
      exitUsageError(`Missing value for ${arg}`, USAGE_HINT);
    }
    if (arg === "--port") {
      const raw = args[++i];
      const parsed = Number(raw);
      if (!/^\d+$/.test(raw) || parsed > 65535) {
        exitUsageError(`Invalid --port: "${raw}". Use a number from 0 to 65535.`);
      }
      port = parsed;
    } else if (arg === "--protocol") {
      const raw = args[++i];
      if (!isProtocol(raw)) exitUsageError(`Unknown --protocol: "${raw}". Valid: ${PROTOCOLS.join(", ")}`);
      protocol = raw;
    } else if (arg === "--transport") {
      const raw = args[++i];
      if (!isTransport(raw)) exitUsageError(`Unknown --transport: "${raw}". Valid: ${TRANSPORTS.join(", ")}`);
      transport = raw;
    } else if (arg === "--name") {
      name = args[++i];
    } else if (arg === "--agent") {
      agentPath = args[++i];
    } else if (arg === "--provider") {
      const raw = args[++i];
      if (!isValidProvider(raw)) {
        exitUsageError(`Unknown provider: "${raw}". Valid: ${VALID_PROVIDERS.join(", ")}`);
      }
      provider = raw;
    } else if (arg === "--model") {
      model = args[++i];
    } else if (arg === "--with-tools") {
      withTools = true;
    } else if (arg === "--with-reasoning") {
      withReasoning = true;
    } else if (arg === "--with-memory") {
      enableMemory = true;
      const tier = args[i + 1];
      if (tier === "enhanced" || tier === "2") {
        memoryEnhanced = true;
        i++;
      } else if (tier === "1" || tier === "basic") {
        i++;
      }
    } else {
      exitUsageError(`Unknown option: ${arg}`, USAGE_HINT);
    }
  }

  if (transport === "stdio" && protocol !== "mcp") {
    exitUsageError("--transport stdio needs --protocol mcp (A2A is HTTP only).", USAGE_HINT);
  }
  if (transport === "stdio" && port !== undefined) {
    exitUsageError("--port has no effect with --transport stdio; drop it or use --transport http.", USAGE_HINT);
  }

  return {
    protocol,
    transport,
    port: port ?? (protocol === "mcp" ? 3001 : 3000),
    ...(name !== undefined ? { name } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(agentPath !== undefined ? { agentPath } : {}),
    withTools,
    withReasoning,
    enableMemory,
    memoryEnhanced,
  };
}

/**
 * The builder `rax serve` builds: the agent file (flags override it) or a
 * flag-only agent, with A2A on the port and the `--with-*` capabilities.
 * An agent file problem exits 2.
 */
export async function serveAgentBuilder(
  opts: ServeOptions,
): Promise<{ builder: ReactiveAgentBuilder; label: { name: string; provider: string; model?: string } }> {
  let builder: ReactiveAgentBuilder;
  let label: { name: string; provider: string; model?: string };
  if (opts.agentPath) {
    const loaded = await loadCliAgentFile(opts.agentPath, {
      provider: opts.provider,
      model: opts.model,
      name: opts.name,
    });
    if (Either.isLeft(loaded)) exitUsageError(loaded.left.message);
    for (const line of loaded.right.warnings) console.error(warn(line));
    const config = loaded.right.config;
    label = { name: config.name, provider: config.provider, model: config.model };
    builder = await agentConfigToBuilder(config);
  } else {
    label = { name: opts.name ?? "agent", provider: opts.provider ?? "test", model: opts.model ?? "test" };
    builder = ReactiveAgents.create()
      .withName(label.name)
      .withProvider(opts.provider ?? "test")
      .withModel(label.model ?? "test");
  }
  // Env key first, else the per-user key store (`rax keys set <provider>`).
  // Notices go to stderr: with --transport stdio, stdout carries only MCP.
  const provider = label.provider;
  if (isValidProvider(provider)) {
    const keyResolution = resolveCliProviderKey(provider);
    const missingKey = missingProviderKeyError(provider, keyResolution);
    if (missingKey) exitUsageError(missingKey.message, missingKey.detail);
    const keyNotice = storedKeyNotice(provider, keyResolution);
    if (keyNotice) console.error(info(keyNotice));
    builder = withStoredProviderKey(builder, provider, keyResolution);
  }
  if (opts.protocol === "a2a") builder = builder.withA2A({ port: opts.port });

  // Built-ins are opt-in in the framework: a bare `.withTools()` gives the
  // model no capability tools, so `--with-tools` would enable nothing.
  if (opts.withTools) builder = builder.withTools({ builtins: true });
  if (opts.withReasoning) builder = builder.withReasoning();
  if (opts.enableMemory) builder = opts.memoryEnhanced ? builder.withMemory({ tier: "enhanced" }) : builder.withMemory();
  return { builder, label };
}

export async function runServe(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    box(HELP, { title: " rax serve " });
    return;
  }

  const opts = parseServeArgs(argv);
  // stdio: claim stdout for MCP before anything (agent build included) can print.
  const protocolOut = opts.transport === "stdio" ? reserveStdoutForProtocol() : undefined;
  const { builder, label } = await serveAgentBuilder(opts);

  const what = opts.protocol === "mcp" ? `MCP server (${opts.transport})` : "A2A server";
  banner("rax serve", `Starting ${what}: ${label.name}`);
  if (opts.transport === "http") console.log(kv("Port", String(opts.port)));
  if (opts.agentPath) console.log(kv("Agent file", opts.agentPath));
  console.log(kv("Provider", `${label.provider}${label.model ? ` (${label.model})` : ""}`));
  console.log(kv("Tools", opts.withTools ? "built-ins enabled" : "disabled"));
  console.log(kv("Reasoning", opts.withReasoning ? "enabled" : "disabled"));
  console.log(kv("Memory", opts.enableMemory ? (opts.memoryEnhanced ? "enhanced" : "basic") : "disabled"));

  // Build the agent and start the A2A server. Awaited so a rejection from
  // either the build step or `agent.serveA2A()` itself (e.g. EADDRINUSE, a
  // `secureServe` non-loopback refusal) surfaces through the command's
  // normal `fail(...)` + exit path instead of becoming an unhandled promise
  // rejection (final-review Minor #3).
  if (opts.protocol === "a2a") {
    await startServer(builder.build(), label.name, opts.port);
    return;
  }
  const agent = await buildAgent(builder.build());
  const target = { name: label.name, port: opts.port, argv };
  if (protocolOut) await serveMcpStdio(agent, target, protocolOut);
  else await serveMcpHttp(agent, target);
}

/** Await the agent build; a failure prints on stderr and exits 1. */
async function buildAgent(agentPromise: Promise<ReactiveAgent>): Promise<ReactiveAgent> {
  try {
    return await agentPromise;
  } catch (err) {
    console.error(fail(`Failed to build agent: ${err}`));
    process.exit(1);
  }
}

/**
 * Reads a CLI-facing env var, falling back to its deprecated predecessor with
 * a one-line stderr warning. `RA_SERVE_*` was the CLI's own ad-hoc naming from
 * when it hand-rolled its server; `RA_A2A_*` (read directly by
 * `agent.serveA2A()` / `packages/a2a`'s HTTP server) is now canonical since it
 * names the protocol, not the command. Kept as a fallback, not dropped,
 * because these are user-facing env vars that existing deployments may set.
 */
function readEnvWithDeprecatedFallback(canonical: string, deprecated: string): string | undefined {
  if (process.env[canonical] !== undefined) return process.env[canonical];
  if (process.env[deprecated] !== undefined) {
    console.error(fail(`${deprecated} is deprecated; use ${canonical} instead.`));
    return process.env[deprecated];
  }
  return undefined;
}

async function startServer(
  agentPromise: Promise<ReactiveAgent>,
  name: string,
  port: number,
) {
  const agent = await buildAgent(agentPromise);

  const hostname = readEnvWithDeprecatedFallback("RA_A2A_HOST", "RA_SERVE_HOST");
  const token = readEnvWithDeprecatedFallback("RA_A2A_TOKEN", "RA_SERVE_TOKEN");

  let handle: Awaited<ReturnType<ReactiveAgent["serveA2A"]>>;
  try {
    handle = await agent.serveA2A({
      port,
      description: `A2A agent: ${name}`,
      hostname,
      token,
    });
  } catch (err) {
    console.error(fail(`Failed to start A2A server: ${err}`));
    process.exit(1);
  }

  const boundHost = hostname ?? "127.0.0.1";
  console.log("");
  console.log(success(`A2A server ready on port ${handle.port}`));
  console.log(kv("Agent Card", `http://${boundHost}:${handle.port}/.well-known/agent.json`));
  console.log(kv("JSON-RPC", `http://${boundHost}:${handle.port}/`));
  console.log(muted("\nUse Ctrl+C to stop"));

  // Keep the process alive
  process.on("SIGINT", () => {
    console.log(info("Shutting down A2A server..."));
    handle.stop().then(() => process.exit(0));
  });

  process.on("SIGTERM", () => {
    handle.stop().then(() => process.exit(0));
  });
}
