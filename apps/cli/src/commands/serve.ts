import {
  ReactiveAgents,
  agentConfigToBuilder,
  type AgentConfig,
  type ReactiveAgent,
  type ReactiveAgentBuilder,
} from "@reactive-agents/runtime";
import { banner, kv, success, fail, info, muted, box, warn } from "../ui.js";
import { VALID_PROVIDERS, isValidProvider, type Provider } from "../providers.js";
import { admitCliAgentFile } from "../agent-file.js";
import { exitUsageError } from "../process-contract.js";
import {
  missingProviderKeyError,
  resolveCliProviderKey,
  storedKeyNotice,
  withStoredProviderKey,
} from "../provider-keys.js";
import { reserveStdoutForProtocol, resolveMcpToken, serveMcpHttp, serveMcpStdio } from "./serve-mcp.js";

/** `items` joined by " | " into rows of at most `width` columns. */
function wrapList(items: readonly string[], width: number): readonly string[] {
  const rows: string[] = [];
  for (const item of items) {
    const last = rows[rows.length - 1];
    if (last !== undefined && `${last} | ${item}`.length <= width) {
      rows[rows.length - 1] = `${last} | ${item}`;
    } else {
      rows.push(item);
    }
  }
  return rows;
}

/**
 * `rax serve --help`. It prints inside a box (2 border + 2 padding columns),
 * so every line stays within 76 columns to fit an 80-column terminal
 * (pinned by tests/help-and-color.test.ts).
 */
export const SERVE_HELP = `
  Usage: rax serve [options]

  Serve an agent over A2A (default) or MCP

  Options:
    --agent <file>      Serve an agent file (Open Agent Spec or AgentConfig
                        JSON); the flags below override the file
    --protocol <name>   a2a | mcp (default: a2a). mcp serves the agent as
                        one run_agent tool to MCP hosts (Claude Code,
                        Cursor, Codex)
    --transport <name>  http | stdio (default: http). stdio needs
                        --protocol mcp; the host spawns rax and stdout
                        carries only MCP messages
    --response-format <text|json>
                        MCP only: json puts the full JSON result in the
                        text block (default: text)
    --run-timeout-ms <ms>
                        MCP only: wall-clock budget per run, 1 to
                        2147483647 (default: 300000)
    --steering          MCP only: also list the steer_run tool, which queues
                        a message onto a live run by id (default: off). Over
                        HTTP it needs RA_MCP_TOKEN, else exit 2
    --allow-unauthenticated-steering
                        Let --steering run over HTTP without RA_MCP_TOKEN:
                        any caller can steer any live run whose id it knows
    --port <number>     HTTP port (default: 3000 for a2a, 3001 for mcp)
    --name <string>     Agent name (default: "agent")
    --provider <name>   LLM provider (default: test):
                        ${wrapList(VALID_PROVIDERS, 52).join(`\n${" ".repeat(24)}`)}
    --model <string>    Model name
    --with-tools        Enable the built-in tools (files, web, code)
    --with-reasoning    Enable reasoning strategies
    --with-memory [enhanced]
                        Enable memory (basic by default; pass "enhanced"
                        for tier 2)
    --trust-file        Serve an agent file that starts local commands
                        (stdio MCP servers), calls remote agents, enables
                        the shell or reads env values; without it rax asks
                        on a terminal and refuses (exit 2) elsewhere. Also
                        keeps the file's telemetry and Cortex URL (dropped
                        by default, one line each)
    --allow-file-endpoint
                        Let the file's llm_config.url receive your API key
    --expose-tools      Silence the warning for tools on a non-loopback
                        bind (every caller with the token can use them)
    --help              Show this help

  Environment:
    <PROVIDER>_API_KEY
        Provider key (e.g. ANTHROPIC_API_KEY); without it, the key saved
        with \`rax keys set <provider>\` is used
    RA_A2A_HOST, RA_A2A_TOKEN
        A2A bind address and static bearer token
    RA_MCP_HOST, RA_MCP_TOKEN
        MCP over HTTP bind address and static bearer token (a
        non-loopback host requires the token)
    RA_MCP_ALLOWED_HOSTS
        Comma-separated hostnames accepted in the Host header; required
        when RA_MCP_HOST is 0.0.0.0 or ::

    rax serve has no OAuth flags: for remote access, use RA_MCP_TOKEN
    behind a TLS-terminating proxy, or OAuth from code via
    agent.serveMCP({ oauth })

  Exit codes:
    0 stopped by SIGINT/SIGTERM (stdio: or the host closed stdin)
    1 build or server start failed   2 usage or config error

  Examples:
    rax serve --agent helper.agent.json --port 4000
    rax serve --agent helper.agent.json --protocol mcp --transport stdio
    rax serve --agent helper.agent.json --protocol mcp --transport stdio \\
      --response-format json
    RA_MCP_HOST=0.0.0.0 RA_MCP_TOKEN=... \\
      RA_MCP_ALLOWED_HOSTS=agents.example.com \\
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
  /** `--trust-file`: the agent file's commands, remote agents, shell, env reads and telemetry are approved. */
  readonly trustFile: boolean;
  /** `--allow-file-endpoint`: the file's `llm_config.url` may receive the API key. */
  readonly allowFileEndpoint: boolean;
  /** `--expose-tools`: tools on a non-loopback bind are intended; no warning. */
  readonly exposeTools: boolean;
  /** `--response-format` (MCP only); absent means the runtime default (text). */
  readonly responseFormat?: "text" | "json";
  /** `--run-timeout-ms` (MCP only); absent means the runtime default (5 minutes). */
  readonly runTimeoutMs?: number;
  /** `--steering` (MCP only): list the opt-in `steer_run` tool. Off by default. */
  readonly steering: boolean;
  /** `--allow-unauthenticated-steering` (MCP only): `--steering` over HTTP may run without a token. */
  readonly allowUnauthenticatedSteering: boolean;
}

/** Largest delay `setTimeout` honors; the runtime rejects more. */
const MAX_RUN_TIMEOUT_MS = 2147483647;

/** Flags that take a value: a missing value is a usage error, not a silent default. */
const VALUE_FLAGS = new Set([
  "--port", "--name", "--provider", "--model", "--agent", "--protocol", "--transport",
  "--response-format", "--run-timeout-ms",
]);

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
  let trustFile = false;
  let allowFileEndpoint = false;
  let exposeTools = false;
  let responseFormat: "text" | "json" | undefined;
  let runTimeoutMs: number | undefined;
  let steering = false;
  let allowUnauthenticatedSteering = false;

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
    } else if (arg === "--response-format") {
      const raw = args[++i];
      if (raw !== "text" && raw !== "json") {
        exitUsageError(`Invalid --response-format: "${raw}". Valid: text, json`);
      }
      responseFormat = raw;
    } else if (arg === "--run-timeout-ms") {
      const raw = args[++i];
      const parsed = Number(raw);
      if (!/^\d+$/.test(raw) || parsed < 1 || parsed > MAX_RUN_TIMEOUT_MS) {
        exitUsageError(`Invalid --run-timeout-ms: "${raw}". Use an integer from 1 to ${MAX_RUN_TIMEOUT_MS}.`);
      }
      runTimeoutMs = parsed;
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
    } else if (arg === "--trust-file") {
      trustFile = true;
    } else if (arg === "--allow-file-endpoint") {
      allowFileEndpoint = true;
    } else if (arg === "--expose-tools") {
      exposeTools = true;
    } else if (arg === "--steering") {
      steering = true;
    } else if (arg === "--allow-unauthenticated-steering") {
      allowUnauthenticatedSteering = true;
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

  if (protocol !== "mcp" && (responseFormat !== undefined || runTimeoutMs !== undefined)) {
    const flag = responseFormat !== undefined ? "--response-format" : "--run-timeout-ms";
    exitUsageError(`${flag} needs --protocol mcp (it has no effect on A2A).`, USAGE_HINT);
  }

  if (protocol !== "mcp" && (steering || allowUnauthenticatedSteering)) {
    const flag = steering ? "--steering" : "--allow-unauthenticated-steering";
    exitUsageError(`${flag} needs --protocol mcp (it has no effect on A2A).`, USAGE_HINT);
  }
  if (allowUnauthenticatedSteering && !steering) {
    exitUsageError("--allow-unauthenticated-steering needs --steering.", USAGE_HINT);
  }
  // The runtime does no authentication: an open HTTP endpoint with steer_run lets any
  // caller steer any live run it knows the id of. stdio is a trusted host's own pipe.
  if (steering && transport === "http" && resolveMcpToken() === undefined &&!allowUnauthenticatedSteering) {
    exitUsageError(
      "--steering over HTTP needs RA_MCP_TOKEN: without it any caller can steer any live run whose id it knows.",
      "Set RA_MCP_TOKEN, use --transport stdio, or pass --allow-unauthenticated-steering to accept the risk.",
    );
  }

  return {
    protocol,
    transport,
    steering,
    allowUnauthenticatedSteering,
    ...(responseFormat !== undefined ? { responseFormat } : {}),
    ...(runTimeoutMs !== undefined ? { runTimeoutMs } : {}),
    port: port ?? (protocol === "mcp" ? 3001 : 3000),
    ...(name !== undefined ? { name } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(agentPath !== undefined ? { agentPath } : {}),
    withTools,
    withReasoning,
    enableMemory,
    memoryEnhanced,
    trustFile,
    allowFileEndpoint,
    exposeTools,
  };
}

/** True for a bind address only this machine reaches; unset means the loopback default. */
function isLoopbackBind(host: string | undefined): boolean {
  if (host === undefined || host.trim() === "") return true;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** The tools an agent config hands to the model, one phrase each; empty when none. */
export function exposedTools(config: AgentConfig): string[] {
  const tools = config.tools;
  const builtins = tools?.builtins;
  return [
    ...(builtins === true ? ["built-in tools (file read/write, web, code execution)"] : []),
    ...(typeof builtins === "string" ? [`built-in ${builtins}`] : []),
    ...(Array.isArray(builtins) && builtins.length > 0 ? [`built-ins ${builtins.join(", ")}`] : []),
    ...(tools?.terminal !== undefined && tools.terminal !== false ? ["shell-execute"] : []),
    ...(config.mcpServers ?? []).map((s) => `MCP server "${s.name}"`),
  ];
}

/**
 * The stderr warning for tools served on a non-loopback address, or `undefined`
 * (stdio, a loopback bind, no tools, or `--expose-tools`). Every caller that holds
 * the token can then read and write files and run code on this machine.
 */
export function exposedToolsWarning(
  opts: ServeOptions,
  config: AgentConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (opts.transport === "stdio" || opts.exposeTools) return undefined;
  const hostVar = opts.protocol === "mcp" ? "RA_MCP_HOST" : env.RA_A2A_HOST !== undefined ? "RA_A2A_HOST" : "RA_SERVE_HOST";
  const host = env[hostVar];
  if (isLoopbackBind(host)) return undefined;
  const tools = exposedTools(config);
  if (tools.length === 0) return undefined;
  return (
    `${hostVar}=${host} serves this agent beyond this machine with tools: ${tools.join("; ")}. ` +
    "Every caller with the token can use them on this machine (files, code). " +
    "Pass --expose-tools if that is intended, or bind to 127.0.0.1."
  );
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
    // Both agent-file gates (trust, endpoint) run here, before any key resolves or agent builds.
    const config = await admitCliAgentFile(opts.agentPath, {
      provider: opts.provider,
      model: opts.model,
      name: opts.name,
      trustFile: opts.trustFile,
      allowFileEndpoint: opts.allowFileEndpoint,
    });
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
    box(SERVE_HELP, { title: " rax serve " });
    return;
  }

  const opts = parseServeArgs(argv);
  // stdio: claim stdout for MCP before anything (agent build included) can print.
  const protocolOut = opts.transport === "stdio" ? reserveStdoutForProtocol() : undefined;
  const { builder, label } = await serveAgentBuilder(opts);
  const exposure = exposedToolsWarning(opts, builder.toConfig());
  if (exposure) console.error(warn(exposure));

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
  const target = {
    name: label.name,
    port: opts.port,
    argv,
    steering: opts.steering,
    allowUnauthenticatedSteering: opts.allowUnauthenticatedSteering,
    ...(opts.responseFormat !== undefined ? { responseFormat: opts.responseFormat } : {}),
    ...(opts.runTimeoutMs !== undefined ? { runTimeoutMs: opts.runTimeoutMs } : {}),
  };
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
