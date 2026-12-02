import { Elysia, t, type Static } from "elysia";
import { Effect, type Layer } from "effect";
import { CortexStoreService } from "../services/store-service.js";
import { launchParamsToBuildParams } from "../services/runner-service.js";
import { cortexAgentSource, type CortexOnlySetting } from "../services/cortex-agent-source.js";
import { redactExportParams } from "../services/export-url-redaction.js";
import { cortexAgentFile, importCortexAgentFile } from "../services/cortex-agent-file.js";
import type { SavedMcpServerRef } from "../services/agent-config-to-cortex.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { effectiveOllamaEndpoint } from "../services/ollama-cloud.js";
import { AgentConfigBodyFields } from "./agent-config-body.js";
import { runBodyToLaunchParams } from "./runs.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { listVariables } from "../db/variable-queries.js";
import { rewriteTokens } from "../services/resolve-template.js";
import { applyVariablesPlan, planImportedContent, renameMapOf } from "../services/variable-transfer.js";
import { VariableChoicesBody, choicesOfBody } from "./variable-choices.js";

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
  /** Bundle the referenced non-secret global variables with the export (secrets are names only). Default off. */
  includeVariables: t.Optional(t.Boolean()),
  ...AgentConfigBodyFields,
});

/**
 * Body for `POST /api/agent-config/import`: the agent file's text, the importer's choices for the file's
 * variables, and whether to write the globals now (`applyVariables`; otherwise the response only plans them).
 */
export const AgentImportBody = t.Object({
  text: t.String({ maxLength: 2_000_000 }),
  variables: t.Optional(VariableChoicesBody),
  applyVariables: t.Optional(t.Boolean()),
});

/** Options for {@link agentConfigSourceRouter}. */
export interface AgentConfigSourceRouterOptions {
  /** Saved MCP servers (id and name), for attaching an imported file's servers by name. */
  readonly savedMcpServers?: () => readonly SavedMcpServerRef[];
  /** The database of global variables: bundled by an export that asks, planned and written by an import. */
  readonly variablesDb?: CortexDb;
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

  /** Runs `f` over the export's params with URL secrets replaced (`export-url-redaction.ts`); `notes` list where. */
  const exportWith = async <A>(b: Static<typeof AgentSourceBody>, f: (params: BuildCortexAgentParams, notes: readonly CortexOnlySetting[]) => A) => {
    const program = paramsOf(b).pipe(
      Effect.flatMap((raw) => {
        const { params, notes } = redactExportParams(raw);
        return Effect.try({ try: () => f(params, notes), catch: (e) => (e instanceof Error ? e.message : String(e)) });
      }),
    );
    return Effect.runPromise(Effect.either(program.pipe(Effect.provide(storeLayer))));
  };

  /** The globals to bundle: only when the export asked for it (default off) and a variables database is wired. */
  const bundleRows = (b: Static<typeof AgentSourceBody>) =>
    b.includeVariables === true && options.variablesDb ? listVariables(options.variablesDb) : undefined;

  const rowsOption = (b: Static<typeof AgentSourceBody>) => {
    const variableRows = bundleRows(b);
    return variableRows ? { variableRows } : {};
  };

  return new Elysia({ prefix: "/api/agent-config" })
    .post(
      "/source",
      async ({ body, set }) => {
        const result = await exportWith(body, (params, notes) => {
          const out = cortexAgentSource(params, "agent", bundleRows(body));
          return { ...out, notInCode: [...out.notInCode, ...notes] };
        });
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
        const result = await exportWith(body, (params, notes) => {
          const out = cortexAgentFile(params, {
            nameFallback: "agent",
            ...(params.provider === "ollama" ? { llmUrl: effectiveOllamaEndpoint() } : {}),
            ...rowsOption(body),
          });
          return { ...out, notInFile: [...out.notInFile, ...notes] };
        });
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
        // The bundled variables block is untrusted: it is read here, never sent back as written.
        const { variablesBlock, ...imported } = result.right;
        const db = options.variablesDb;
        if (!db) return imported;
        const agentVariables = Array.isArray(imported.fields.variables)
          ? imported.fields.variables.flatMap((v: unknown) => (typeof v === "object" && v !== null && typeof (v as { name?: unknown }).name === "string" ? [(v as { name: string }).name] : []))
          : [];
        const vars = planImportedContent(db, { block: variablesBlock, content: imported.fields, agentVariableNames: agentVariables, choices: choicesOfBody(body.variables) });
        if (!vars) return imported;
        if (body.applyVariables !== true) return { ...imported, variablesPlan: vars.plan, variableProblems: vars.problems };
        const outcome = applyVariablesPlan(db, vars.plan);
        if (!outcome.ok) {
          set.status = 500;
          return { error: `Could not save the variables, nothing was changed: ${outcome.error}`, reason: "apply-failed" };
        }
        // A rename or map choice makes the imported fields follow the variable's new name.
        return {
          ...imported,
          fields: rewriteTokens(imported.fields, renameMapOf(vars.plan)),
          variablesPlan: vars.plan,
          variableProblems: vars.problems,
          variablesOutcome: outcome,
        };
      },
      { body: AgentImportBody },
    );
};
