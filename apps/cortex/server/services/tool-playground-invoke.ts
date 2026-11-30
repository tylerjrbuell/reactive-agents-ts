import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import { ToolService, createToolsLayer, type ToolOutput } from "@reactive-agents/tools";
import { getMcpServer, parseMcpConfig } from "../db/mcp-queries.js";
import { getLabCustomTool } from "../db/lab-custom-tools-queries.js";
import { approvalRequiredToolNames, labCustomToDefinition, parseCatalogToolId } from "./tool-catalog.js";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { toMcpConnectConfig } from "./mcp-connect-config.js";
import { authRequiredLine, isMcpAuthRequired } from "./mcp-auth-required.js";
import { scrubMcpError } from "./mcp-probe.js";

const PLAYGROUND_AGENT = "cortex-lab";
const PLAYGROUND_SESSION = "tool-playground";

export type PlaygroundInvokeResult =
  | { ok: true; output: ToolOutput }
  | { ok: false; error: string; httpStatus: number; approvalRequired?: true; authRequired?: true };

/**
 * The playground calls `ToolService.execute` directly, which has no approval gate. A tool
 * the framework flags `requiresApproval` (code-execute, file-write, file-edit, docker, the
 * full shell) therefore runs only when the caller says a person approved this call
 * (`approved: true`; the Workshop asks first). Without it the answer is 409 and nothing runs.
 */
export function playgroundApprovalGate(catalogId: string, approved: boolean): PlaygroundInvokeResult | undefined {
  const ref = parseCatalogToolId(catalogId);
  if (!ref || ref.tag !== "builtin" || approved) return undefined;
  if (!approvalRequiredToolNames().includes(ref.registryName)) return undefined;
  return {
    ok: false,
    httpStatus: 409,
    approvalRequired: true,
    error: `${ref.registryName} runs code or changes files on this machine and needs approval. Confirm to run it.`,
  };
}

function formatToolError(e: unknown): string {
  if (e && typeof e === "object" && "_tag" in e) {
    const t = (e as { _tag: string; message?: string })._tag;
    const m = (e as { message?: string }).message;
    return m ? `${t}: ${m}` : t;
  }
  return e instanceof Error ? e.message : String(e);
}

export function invokeCatalogTool(
  db: Database,
  catalogId: string,
  args: Record<string, unknown>,
  approved = false,
): Promise<PlaygroundInvokeResult> {
  const gated = playgroundApprovalGate(catalogId, approved);
  if (gated) return Promise.resolve(gated);
  const ref = parseCatalogToolId(catalogId);
  if (!ref) {
    return Promise.resolve({ ok: false, error: "Invalid tool id", httpStatus: 400 });
  }

  if (ref.tag === "meta") {
    return Promise.resolve({
      ok: false,
      error:
        "Meta tools run inside an agent with .withMetaTools() and shared services — use a desk run to exercise them.",
      httpStatus: 400,
    });
  }

  const layer = createToolsLayer();

  if (ref.tag === "builtin") {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      return yield* tools.execute({
        toolName: ref.registryName,
        arguments: args,
        agentId: PLAYGROUND_AGENT,
        sessionId: PLAYGROUND_SESSION,
      });
    });
    return Effect.runPromise(program.pipe(Effect.provide(layer))).then(
      (output) => ({ ok: true as const, output }),
      (e) => ({ ok: false as const, error: formatToolError(e), httpStatus: 500 }),
    );
  }

  if (ref.tag === "custom") {
    const row = getLabCustomTool(db, ref.toolId);
    if (!row || row.disabled === 1) {
      return Promise.resolve({ ok: false, error: "Custom tool not found or disabled", httpStatus: 404 });
    }
    const def = labCustomToDefinition(row);
    if (!def) {
      return Promise.resolve({ ok: false, error: "Invalid custom tool definition", httpStatus: 400 });
    }

    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.register(def, (a) =>
        Effect.succeed({
          ok: true,
          labEcho: true,
          tool: def.name,
          received: a,
        }),
      );
      return yield* tools.execute({
        toolName: def.name,
        arguments: args,
        agentId: PLAYGROUND_AGENT,
        sessionId: PLAYGROUND_SESSION,
      });
    });

    return Effect.runPromise(program.pipe(Effect.provide(layer))).then(
      (output) => ({ ok: true as const, output }),
      (e) => ({ ok: false as const, error: formatToolError(e), httpStatus: 500 }),
    );
  }

  // MCP
  const row = getMcpServer(db, ref.serverId);
  if (!row) {
    return Promise.resolve({ ok: false, error: "MCP server not found", httpStatus: 404 });
  }
  const cfg = parseMcpConfig(row);
  const connectCfg = toMcpConnectConfig(cfg);
  if (connectCfg.transport === undefined) {
    return Promise.resolve({
      ok: false,
      error: `MCP server "${cfg.name}": cannot infer transport. Give it a command or an endpoint.`,
      httpStatus: 500,
    });
  }

  const program = Effect.gen(function* () {
    const tools = yield* ToolService;
    const disconnectQuiet = tools.disconnectMCPServer(cfg.name).pipe(
      Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/tool-playground-invoke.ts:mcp-disconnect", tag: errorTag(err) })),
    );
    // Connect and run under one `ensuring`, so the transport is released on success, on a failed
    // call and on a failed connect alike (a half-open connect must not leak a subprocess).
    return yield* Effect.gen(function* () {
      yield* tools.connectMCPServer(connectCfg);
      return yield* tools.execute({
        toolName: ref.registryName,
        arguments: args,
        agentId: PLAYGROUND_AGENT,
        sessionId: PLAYGROUND_SESSION,
      });
    }).pipe(Effect.ensuring(disconnectQuiet));
  });

  return Effect.runPromise(program.pipe(Effect.provide(layer))).then(
    (output) => ({ ok: true as const, output }),
    (e): PlaygroundInvokeResult => {
      // The server refused for lack of a login: same typed outcome as Test / Refresh, so the UI points at Sign in.
      if (isMcpAuthRequired(e)) {
        return { ok: false, error: authRequiredLine(scrubMcpError(e, cfg)), httpStatus: 401, authRequired: true };
      }
      return { ok: false, error: formatToolError(e), httpStatus: 500 };
    },
  );
}
