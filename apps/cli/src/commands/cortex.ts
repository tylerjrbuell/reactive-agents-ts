// File: apps/cli/src/commands/cortex.ts
// rax cortex — lazy-loads @reactive-agents/cortex (optional peer dep).
import { banner, fail, info, kv, section } from "../ui.js";
import { ensureBunRuntime } from "../runtime.js";
import { resolve } from "node:path";
import { isOpsInvocation, runCortexOps } from "./cortex-ops.js";

const DEFAULT_PORT = 4321;

export type CortexMcpScope = "read" | "write";

export interface CortexCommandOptions {
  readonly port?: number;
  /** Listen address; loopback (127.0.0.1) unless set. */
  readonly host?: string;
  readonly noOpen?: boolean;
  /** `--data-dir`: Cortex data directory, absolute (default: Cortex's own resolution). */
  readonly dataDir?: string;
  /** `--migrate`: copy a legacy `./.cortex` into the per-user data dir first. */
  readonly migrate?: boolean;
  /** `--mcp`: enable the External Cortex MCP Server facade at `/mcp`. */
  readonly mcp?: boolean;
  /** `--mcp-scopes`: comma-separated scopes (`read`, `write`) for the MCP facade. */
  readonly mcpScopes?: readonly CortexMcpScope[];
}

export function printCortexHelp(): void {
  console.log(`
${section("rax cortex — Companion studio")}
  Visual UI + API for inspecting and managing reactive-agents in real time.

${section("Usage")}
  rax cortex [options]
  rax cortex <noun> [verb] [flags...] [--json] [--input @file|-] [--url <url>]

${section("Control-Plane Client")}
  rax cortex status [--json]            Shorthand for status.get
  rax cortex <noun> --help              List operations for a noun (runs, inbox, autonomic, reflex, ...)
  rax cortex <noun> <verb> --help       Inspect live flags for an operation
  Terms: bot -> autonomic.* (persistent agent); trigger, automation -> reflex.* (stimulus rule)

${section("Options")}
  --port <n>     API listen port (default: ${DEFAULT_PORT}, or env CORTEX_PORT)
  --host <addr>  Listen address (default 127.0.0.1, or env CORTEX_HOST).
                 Any other address requires CORTEX_TOKEN (Cortex refuses to start
                 without it): Cortex can run code and read files
  --no-open      Do not open a browser on start (or set CORTEX_NO_OPEN=1)
  --data-dir <dir>  Data directory (or env REACTIVE_AGENTS_CORTEX_DIR;
                 default ~/.reactive-agents/cortex, or a legacy ./.cortex)
  --migrate      Copy a legacy ./.cortex into the per-user data directory
                 first; never deletes it (or REACTIVE_AGENTS_CORTEX_MIGRATE=1)
  --mcp          Enable the External Cortex MCP Server at /mcp
                 (or env CORTEX_MCP_ENABLED=1)
  --mcp-scopes <scopes>  Comma-separated MCP scopes: read, write (default: read,
                 or env CORTEX_MCP_SCOPES)
  -h, --help     Show this help

${section("Example")}
  rax cortex --migrate --no-open

${section("Install")}
  rax cortex requires @reactive-agents/cortex:
    bun add @reactive-agents/cortex

${section("Environment")}
  CORTEX_PORT       Server port (default ${DEFAULT_PORT})
  CORTEX_HOST       Listen address (default 127.0.0.1)
  CORTEX_TOKEN      Access token; required when --host is not loopback
  CORTEX_RUN_TOKEN  Scoped run token for control-plane ops (takes precedence over CORTEX_TOKEN)
  CORTEX_DATA_DIR   Data directory checked for the 0600 operator token file
  CORTEX_NO_OPEN    Set to 1 to skip opening the browser
  CORTEX_URL        Base URL agents use to reach ingest
  CORTEX_MCP_ENABLED  Set to 1 or true to enable the External MCP Server at /mcp
  CORTEX_MCP_SCOPES   Comma-separated MCP scopes: read, write (default read)
  REACTIVE_AGENTS_CORTEX_DIR      Data directory (like --data-dir)
  REACTIVE_AGENTS_CORTEX_MIGRATE  Set to 1 to migrate (like --migrate)
`.trimEnd());
}

function parseMcpScopes(raw: string): readonly CortexMcpScope[] {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error(
      `--mcp-scopes must be a comma-separated list of 'read' and/or 'write', got: ${raw}`,
    );
  }
  const scopes: CortexMcpScope[] = [];
  for (const part of parts) {
    if (part !== "read" && part !== "write") {
      throw new Error(
        `--mcp-scopes must be a comma-separated list of 'read' and/or 'write', got: ${raw}`,
      );
    }
    if (!scopes.includes(part)) {
      scopes.push(part);
    }
  }
  return scopes;
}

export function parseCortexArgv(
  argv: readonly string[],
): CortexCommandOptions & { readonly showHelp: boolean } {
  let port: number | undefined;
  let host: string | undefined;
  let noOpen = false;
  let showHelp = false;
  let dataDir: string | undefined;
  let migrate = false;
  let mcp = false;
  let mcpScopes: readonly CortexMcpScope[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        showHelp = true;
        break;
      case "--no-open":
        noOpen = true;
        break;
      case "--port": {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new Error("--port requires a value (e.g. --port 4321)");
        }
        const parsed = parseInt(next, 10);
        if (Number.isNaN(parsed) || parsed <= 0 || parsed > 65535) {
          throw new Error(`--port must be a valid port number, got: ${next}`);
        }
        port = parsed;
        i += 1;
        break;
      }
      case "--host": {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error("--host requires a value (e.g. --host 0.0.0.0)");
        }
        host = next;
        i += 1;
        break;
      }
      case "--data-dir": {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error("--data-dir requires a value (e.g. --data-dir ~/cortex-data)");
        }
        dataDir = resolve(next);
        i += 1;
        break;
      }
      case "--migrate":
        migrate = true;
        break;
      case "--mcp":
        mcp = true;
        break;
      case "--mcp-scopes": {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error(
            "--mcp-scopes requires a value (e.g. --mcp-scopes read,write)",
          );
        }
        mcpScopes = parseMcpScopes(next);
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg}. Run 'rax cortex --help' for usage.`);
    }
  }

  return {
    port,
    host,
    noOpen,
    showHelp,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(migrate ? { migrate } : {}),
    ...(mcp ? { mcp } : {}),
    ...(mcpScopes !== undefined ? { mcpScopes } : {}),
  };
}

export async function runCortexCli(argv: readonly string[]): Promise<void> {
  if (isOpsInvocation(argv)) {
    const code = await runCortexOps(argv);
    if (code !== 0) process.exit(code);
    return;
  }

  let parsed: ReturnType<typeof parseCortexArgv>;
  try {
    parsed = parseCortexArgv(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(fail(message));
    process.exit(1);
  }

  if (parsed.showHelp) {
    printCortexHelp();
    return;
  }

  // The Cortex server is built on Bun (Bun.serve, bun:sqlite). On Node this
  // re-runs the command under Bun when installed, else prints one line.
  ensureBunRuntime("cortex", "the Cortex server runs on Bun");

  const port =
    parsed.port ?? parseInt(process.env.CORTEX_PORT ?? String(DEFAULT_PORT), 10);
  const noOpen = parsed.noOpen || process.env.CORTEX_NO_OPEN === "1";

  // Lazy-load: @reactive-agents/cortex is an optional peer dep (not declared in
  // package.json). When the user hasn't installed it, give a clear actionable error.
  type CortexModule = {
    startCortexServer: (config: {
      port: number;
      hostname?: string;
      openBrowser: boolean;
      dbPath?: string;
      dataDir?: string;
      migrateLegacyData?: boolean;
      staticAssetsPath?: string;
      mcp?: {
        readonly enabled: boolean;
        readonly scopes?: readonly ("read" | "write")[];
      };
    }) => Promise<unknown>;
  };
  let cortex: CortexModule;
  try {
    // Optional peer dep — not declared in package.json. May be missing at runtime.
    // The module-level dynamic import suppresses TS resolution and lets us catch failure.
    const moduleSpecifier = "@reactive-agents/cortex";
    cortex = (await import(moduleSpecifier)) as CortexModule;
  } catch {
    console.error(fail("rax cortex requires @reactive-agents/cortex."));
    console.error();
    console.error(info("Install it:"));
    console.error(info("  bun add @reactive-agents/cortex"));
    console.error();
    console.error(info("Or, from a reactive-agents source checkout:"));
    console.error(info("  bun run cortex"));
    process.exit(1);
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpEnabled =
    parsed.mcp === true ||
    process.env.CORTEX_MCP_ENABLED === "true" ||
    process.env.CORTEX_MCP_ENABLED === "1";
  banner("Cortex studio", "UI + API for visual agent inspection");
  console.log();
  console.log(kv("URL", baseUrl));
  console.log(kv("Ingest (WS)", `ws://127.0.0.1:${port}/ws/ingest`));
  if (mcpEnabled) {
    console.log(kv("MCP (HTTP)", `${baseUrl}/mcp`));
  }
  console.log();
  console.log(info("Starting server… (Ctrl+C to stop)"));
  console.log();

  // Clean shutdown on SIGINT/SIGTERM. Bun listens forever, so we explicitly exit.
  const shutdown = (): void => {
    console.log();
    console.log(info("Shutting down cortex…"));
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await cortex.startCortexServer({
    port,
    ...(parsed.host !== undefined ? { hostname: parsed.host } : {}),
    openBrowser: !noOpen,
    // Unset: Cortex reads REACTIVE_AGENTS_CORTEX_DIR / REACTIVE_AGENTS_CORTEX_MIGRATE itself.
    ...(parsed.dataDir !== undefined ? { dataDir: parsed.dataDir } : {}),
    ...(parsed.migrate === true ? { migrateLegacyData: true } : {}),
    ...(parsed.mcp === true
      ? {
          mcp: {
            enabled: true,
            ...(parsed.mcpScopes !== undefined ? { scopes: parsed.mcpScopes } : {}),
          },
        }
      : {}),
    // staticAssetsPath auto-resolves inside startCortexServer to ../ui/build
    // relative to the bundled module — both source layout and npm-installed layout work.
  });
}
