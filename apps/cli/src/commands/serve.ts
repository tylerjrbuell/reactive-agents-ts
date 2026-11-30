import { ReactiveAgents, agentConfigToBuilder, type ReactiveAgent, type ReactiveAgentBuilder } from "@reactive-agents/runtime";
import { Either } from "effect";
import { banner, kv, success, fail, info, muted, box, warn } from "../ui.js";
import { VALID_PROVIDERS, isValidProvider, providerList, type Provider } from "../providers.js";
import { loadCliAgentFile } from "../agent-file.js";
import { exitUsageError } from "../process-contract.js";

const HELP = `
  Usage: rax serve [options]

  Start an agent as an A2A server

  Options:
    --agent <file>      Serve an agent file (Open Agent Spec or AgentConfig JSON);
                        the flags below override the file
    --port <number>      Port for A2A server (default: 3000)
    --name <string>     Agent name (default: "agent")
    --provider <name>   LLM provider: ${providerList("|")} (default: test)
    --model <string>    Model name
    --with-tools        Enable the built-in tools (files, web, code)
    --with-reasoning    Enable reasoning strategies
    --with-memory [enhanced]   Enable memory (basic by default; pass "enhanced" for tier 2)
    --help              Show this help

  Exit codes:
    0 stopped by SIGINT/SIGTERM   1 build or server start failed   2 usage or config error

  Example:
    rax serve --agent helper.agent.json --port 4000
`.trimEnd();

/** Parsed `rax serve` flags. */
export interface ServeOptions {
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
const VALUE_FLAGS = new Set(["--port", "--name", "--provider", "--model", "--agent"]);

const USAGE_HINT = "Run `rax serve --help` for usage.";

/**
 * Parse `rax serve` flags with `rax run`'s rules: an unknown option, a missing
 * value, a bad `--provider` or a bad `--port` exits 2 (process contract).
 */
export function parseServeArgs(args: readonly string[]): ServeOptions {
  let port = 3000;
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

  return {
    port,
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
    builder = (await agentConfigToBuilder(config)).withA2A({ port: opts.port });
  } else {
    label = { name: opts.name ?? "agent", provider: opts.provider ?? "test", model: opts.model ?? "test" };
    builder = ReactiveAgents.create()
      .withName(label.name)
      .withProvider(opts.provider ?? "test")
      .withModel(label.model ?? "test")
      .withA2A({ port: opts.port });
  }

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
  const { builder, label } = await serveAgentBuilder(opts);

  banner("rax serve", `Starting A2A server: ${label.name}`);
  console.log(kv("Port", String(opts.port)));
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
  await startServer(builder.build(), label.name, opts.port);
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
  let agent: ReactiveAgent;
  try {
    agent = await agentPromise;
  } catch (err) {
    console.error(fail(`Failed to build agent: ${err}`));
    process.exit(1);
  }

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
