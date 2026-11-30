import { Elysia, t, type Static } from "elysia";
import { Effect, type Layer } from "effect";
import { CortexStoreService } from "../services/store-service.js";
import { launchParamsToBuildParams } from "../services/runner-service.js";
import { cortexAgentSource } from "../services/cortex-agent-source.js";
import { cortexAgentFile, importCortexAgentFile } from "../services/cortex-agent-file.js";
import type { SavedMcpServerRef } from "../services/agent-config-to-cortex.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { effectiveOllamaEndpoint } from "../services/ollama-cloud.js";
import { AgentConfigBodyFields } from "./agent-config-body.js";
import { runBodyToLaunchParams } from "./runs.js";

/**
 * Body for `POST /api/agent-config/source` and `/file`: the `POST /api/runs` body
 * with the prompt optional (the UI sends `cortexRunsPostBody`), so an export reads
 * the config exactly as a desk run does.
 */
export const AgentSourceBody = t.Object({
  prompt: t.Optional(t.String()),
  agentName: t.Optional(t.String()),
  variables: t.Optional(t.Array(t.Unknown())),
  variableValues: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number()]))),
  ...AgentConfigBodyFields,
});

/** Body for `POST /api/agent-config/import`: the agent file's text. */
export const AgentImportBody = t.Object({ text: t.String({ maxLength: 2_000_000 }) });

/** Options for {@link agentConfigSourceRouter}. */
export interface AgentConfigSourceRouterOptions {
  /** Saved MCP servers (id and name), for attaching an imported file's servers by name. */
  readonly savedMcpServers?: () => readonly SavedMcpServerRef[];
}

/**
 * Export and import of the Lab's agent:
 * - `POST /api/agent-config/source` → `{ source, notInCode }` ("Export as code").
 * - `POST /api/agent-config/file` → `{ document, notInFile }` (Open Agent Spec, "Export → JSON").
 * - `POST /api/agent-config/import` `{ text }` → the Lab fields and what did not carry
 *   over (`cortex-agent-file.ts`); 422 `{ error, reason }` for a file it cannot read.
 *
 * Exports: body → desk-run params (`runBodyToLaunchParams`, saved MCP servers resolved
 * like a run) → the framework's `agentConfigToSource` / `agentConfigToAgentSpec` over
 * `cortexParamsToAgentConfig`. The workspace is written as given, not checked: the
 * agent may run on another machine.
 */
export const agentConfigSourceRouter = (
  storeLayer: Layer.Layer<CortexStoreService>,
  options: AgentConfigSourceRouterOptions = {},
) => {
  /** The build params an export body describes (`nameFallback` "agent"). */
  const paramsOf = (b: Static<typeof AgentSourceBody>) => {
    const workspace = typeof b.workspace === "string" && b.workspace.trim() !== "" ? b.workspace.trim() : undefined;
    const launch = runBodyToLaunchParams({ ...b, prompt: b.prompt ?? "" }, workspace);
    const provider = launch.provider ?? process.env.CORTEX_RUNNER_PROVIDER ?? "test";
    return Effect.gen(function* () {
      const store = yield* CortexStoreService;
      const mcpConfigs =
        launch.mcpServerIds && launch.mcpServerIds.length > 0
          ? yield* store.getMcpServerConfigsByIds(launch.mcpServerIds)
          : [];
      return launchParamsToBuildParams(launch, provider, mcpConfigs);
    });
  };

  const exportWith = async <A>(b: Static<typeof AgentSourceBody>, f: (params: BuildCortexAgentParams) => A) => {
    const program = paramsOf(b).pipe(
      Effect.flatMap((params) =>
        Effect.try({ try: () => f(params), catch: (e) => (e instanceof Error ? e.message : String(e)) }),
      ),
    );
    return Effect.runPromise(Effect.either(program.pipe(Effect.provide(storeLayer))));
  };

  return new Elysia({ prefix: "/api/agent-config" })
    .post(
      "/source",
      async ({ body, set }) => {
        const result = await exportWith(body, (params) => cortexAgentSource(params, "agent"));
        if (result._tag === "Left") {
          set.status = 400;
          return { error: result.left };
        }
        return result.right;
      },
      { body: AgentSourceBody },
    )
    .post(
      "/file",
      async ({ body, set }) => {
        const result = await exportWith(body, (params) =>
          cortexAgentFile(params, {
            nameFallback: "agent",
            ...(params.provider === "ollama" ? { llmUrl: effectiveOllamaEndpoint() } : {}),
          }),
        );
        if (result._tag === "Left") {
          set.status = 400;
          return { error: result.left };
        }
        return result.right;
      },
      { body: AgentSourceBody },
    )
    .post(
      "/import",
      async ({ body, set }) => {
        const saved = options.savedMcpServers?.() ?? [];
        const result = await Effect.runPromise(Effect.either(importCortexAgentFile(body.text, saved)));
        if (result._tag === "Left") {
          set.status = 422;
          return { error: result.left.message, reason: result.left.reason };
        }
        return result.right;
      },
      { body: AgentImportBody },
    );
};
