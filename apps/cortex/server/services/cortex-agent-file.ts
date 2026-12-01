/**
 * The portable agent file for the Lab: export as an Open Agent Spec document,
 * import from an Agent Spec document, a plain `AgentConfig` JSON or the Lab's
 * older `{ name, config }` envelope.
 *
 * Export is the framework's `agentConfigToAgentSpec` over the same AgentConfig
 * `buildCortexAgent` builds from (`cortexParamsToAgentConfig`), like "Export as
 * code" (`cortex-agent-source.ts`); the same {@link cortexOnlySettings} list
 * names what the file leaves out. Host tools are declared as `ServerTool`
 * entries (name and inputs, never code); for Ollama the file carries the
 * endpoint Cortex uses.
 *
 * Import reads an Agent Spec document or a plain AgentConfig with the
 * framework's `readAgentFileValue` and maps the config back to Lab fields
 * (`agentConfigToCortexFields`). Secrets: export never writes one (framework
 * redaction; a saved provider key is a Cortex overlay and never in the
 * AgentConfig). Import resolves no secret reference: the environment passed to
 * the framework is empty, so a reference is reported in `missingSecrets` and
 * no server-side secret can reach the browser. Telemetry: a file's telemetry
 * upload and Cortex URL are left out in every format and listed in
 * `droppedTelemetry` (Cortex never passes `allowTelemetry`). MCP servers attach to saved
 * Cortex servers by name, whose credentials stay in Cortex's own store.
 */
import { Data, Effect, Either } from "effect";
import {
  agentConfigToAgentSpec,
  readAgentFileValue,
  type AgentConfig,
  type AgentSpecAgent,
  type AgentSpecToolDeclaration,
} from "@reactive-agents/runtime";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { cortexParamsToAgentConfig } from "./cortex-to-agent-config.js";
import { cortexOnlySettings, type CortexOnlySetting } from "./cortex-agent-source.js";
import { agentConfigToCortexFields, type SavedMcpServerRef } from "./agent-config-to-cortex.js";
import { sanitizeImportedFields } from "./raw-config-trust.js";
import type { VariableRow } from "../db/variable-queries.js";
import { referencedGlobalCounts, variableRefsOf } from "./variable-usage.js";
import { globalsSnapshot } from "./global-variables.js";
import { AGENT_FILE_VARIABLES_KEY, bundleIsEmpty, bundleReferenced, variablesBlock } from "./variable-transfer.js";

/** The Agent Spec document for an agent plus the Cortex-only settings it leaves out. */
export interface CortexAgentFile {
  /** Open Agent Spec `Agent` document (write it with `JSON.stringify(document, null, 2)`). */
  readonly document: AgentSpecAgent;
  /** Settings Cortex applies on top of the AgentConfig; not in {@link document}. */
  readonly notInFile: readonly CortexOnlySetting[];
  /** Globals the agent references (what "include variables" would carry); secrets count by name only. */
  readonly referencedGlobals: { readonly plain: number; readonly secret: number };
}

/** Which kind of file the Lab imported. */
export type AgentFileFormat = "agent-spec" | "agent-config" | "cortex-lab";

/** A Lab import: the builder fields plus what did not carry over. */
export interface CortexAgentFileImport {
  readonly format: AgentFileFormat;
  /** Lab builder fields (the UI `AgentConfig` shape). For `cortex-lab`, the file's own config. */
  readonly fields: Record<string, unknown>;
  /** Code tools the file declares; Cortex must provide each one or the agent cannot call it. */
  readonly requiredTools: readonly string[];
  /** Secret references the file names; Cortex does not read secrets from a file. */
  readonly missingSecrets: readonly string[];
  /** Standard fields that were present but have no AgentConfig home. */
  readonly ignored: readonly string[];
  /** `llm_config.url`, when the file sets one (Cortex keeps one server-wide Ollama endpoint). */
  readonly llmUrl?: string;
  /** MCP servers in the file with no saved Cortex server of the same name (not attached). */
  readonly unmatchedMcpServers: readonly string[];
  /**
   * Settings the file set that send run data off the machine, left out (the framework's
   * `droppedTelemetry` names: `reactiveIntelligence.telemetry`, `observability.cortex`).
   * Cortex never opts in with `allowTelemetry`; the user sets these in the Lab on purpose.
   */
  readonly droppedTelemetry: readonly string[];
  /** The file's bundled global variables (`metadata["cortex-variables"]`), UNREAD: validate with `parseVariableBlock`. */
  readonly variablesBlock?: unknown;
}

/** An agent file the Lab cannot import. `reason` is the framework's `AgentSpecError` reason, or `invalid-json`. */
export class AgentFileImportError extends Data.TaggedError("AgentFileImportError")<{
  readonly reason: string;
  readonly message: string;
}> {}

/** Options for {@link cortexAgentFile}. */
export interface CortexAgentFileOptions {
  /** Agent name when `params.agentName` is blank. */
  readonly nameFallback?: string;
  /** LLM endpoint for `llm_config.url` (Cortex passes its effective Ollama endpoint for Ollama). */
  readonly llmUrl?: string;
  /**
   * The globals to bundle (opt-in): the referenced non-secret ones go in the document's
   * `metadata["cortex-variables"]` (secrets as names, never values) and are not listed in `notInFile`.
   * Other Agent Spec readers ignore the key.
   */
  readonly variableRows?: readonly VariableRow[];
}

/** Host tools as Agent Spec `ServerTool` declarations: name, description and inputs, never code. */
function hostToolDeclarations(params: BuildCortexAgentParams): AgentSpecToolDeclaration[] {
  return (params.extraTools ?? []).map((t) => ({
    name: t.definition.name,
    ...(t.definition.description ? { description: t.definition.description } : {}),
    inputs: t.definition.parameters.map((p) => ({
      title: p.name,
      type: p.type,
      ...(p.description ? { description: p.description } : {}),
    })),
  }));
}

/**
 * The Agent Spec document for the agent `params` describe, plus the Cortex-only
 * settings it leaves out.
 *
 * @param params - The build params a run, chat or saved agent would build from.
 * @param options - Name fallback and LLM endpoint; see {@link CortexAgentFileOptions}.
 */
export function cortexAgentFile(params: BuildCortexAgentParams, options: CortexAgentFileOptions = {}): CortexAgentFile {
  const config = cortexParamsToAgentConfig(params, options.nameFallback);
  const spec = agentConfigToAgentSpec(config, {
    tools: hostToolDeclarations(params),
    ...(options.llmUrl !== undefined ? { llmUrl: options.llmUrl } : {}),
  });
  const bundle = options.variableRows ? bundleReferenced(options.variableRows, variableRefsOf(config)) : undefined;
  const document: AgentSpecAgent =
    bundle && !bundleIsEmpty(bundle)
      ? { ...spec, metadata: { ...(spec.metadata ?? {}), [AGENT_FILE_VARIABLES_KEY]: variablesBlock(bundle) } }
      : spec;
  return {
    document,
    notInFile: cortexOnlySettings(params, config, new Set(bundle?.variables.map((v) => v.name))),
    referencedGlobals: referencedGlobalCounts(config, globalsSnapshot()),
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The Lab's older export: `{ name, config }` with the builder config inside. */
const isLabEnvelope = (v: Record<string, unknown>): boolean =>
  isObj(v.config) && Object.keys(v).every((k) => k === "name" || k === "config");

// Both import paths sanitise `rawConfig` (raw-config-trust.ts): a file cannot add MCP servers,
// gateway settings or remote A2A agents through the generic overrides; dropped keys are listed in `ignored`.
// They also drop a file's telemetry upload and Cortex URL (`droppedTelemetry`, the framework's
// `dropUntrustedTelemetry`); an Agent Spec or plain AgentConfig arrives already stripped by the
// framework's `readAgentFileValue`, so the lists are merged without repeats.
function labImport(fields: Record<string, unknown>): CortexAgentFileImport {
  const safe = sanitizeImportedFields(fields);
  return {
    format: "cortex-lab",
    fields: safe.fields,
    requiredTools: [],
    missingSecrets: [],
    ignored: [...safe.dropped],
    unmatchedMcpServers: [],
    droppedTelemetry: [...safe.droppedTelemetry],
  };
}

function configImport(
  format: "agent-spec" | "agent-config",
  config: AgentConfig,
  savedMcp: readonly SavedMcpServerRef[],
  extra: Pick<CortexAgentFileImport, "requiredTools" | "missingSecrets" | "ignored" | "llmUrl" | "droppedTelemetry">,
): CortexAgentFileImport {
  const mapped = agentConfigToCortexFields(config, savedMcp);
  const safe = sanitizeImportedFields(mapped.fields);
  return {
    format,
    fields: safe.fields,
    ...extra,
    ignored: [...extra.ignored, ...safe.dropped],
    unmatchedMcpServers: mapped.unmatchedMcpServers,
    droppedTelemetry: [...new Set([...extra.droppedTelemetry, ...safe.droppedTelemetry])],
  };
}

/**
 * Read an agent file for the Lab.
 *
 * Detection: a `component_type` key is an Agent Spec document; `{ name, config }`
 * is the Lab's older envelope; JSON that decodes as an AgentConfig is a plain
 * AgentConfig; any other JSON object is a Lab builder config (the panel's own
 * export), loaded as is.
 *
 * Fails with {@link AgentFileImportError}: `invalid-json` for text that is not a
 * JSON object, else the framework's `AgentSpecError` reason (a `Flow` root is
 * `unsupported-component`).
 *
 * @param text - The file's text.
 * @param savedMcp - Cortex's saved MCP servers, for attaching the file's servers by name.
 */
export const importCortexAgentFile = (
  text: string,
  savedMcp: readonly SavedMcpServerRef[] = [],
): Effect.Effect<CortexAgentFileImport, AgentFileImportError> =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => new AgentFileImportError({ reason: "invalid-json", message: "The file is not valid JSON." }),
    });
    if (!isObj(parsed)) {
      return yield* new AgentFileImportError({ reason: "invalid-json", message: "The file is not a JSON object." });
    }
    if (isLabEnvelope(parsed)) {
      const config = parsed.config as Record<string, unknown>;
      const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      return labImport(name ? { ...config, agentName: name } : config);
    }
    // The framework reads Agent Spec documents and plain AgentConfigs alike, telemetry rule included.
    // Empty environment: secret references are reported, never filled from this server's env.
    const read = yield* Effect.either(readAgentFileValue(parsed, { env: {} }));
    if (Either.isRight(read)) {
      const loaded = read.right;
      const imported = configImport(loaded.format, loaded.config, savedMcp, {
        requiredTools: loaded.requiredTools,
        missingSecrets: loaded.missingSecrets,
        ignored: loaded.ignored,
        droppedTelemetry: loaded.droppedTelemetry,
        ...(loaded.llmUrl !== undefined ? { llmUrl: loaded.llmUrl } : {}),
      });
      // The bundled global variables (opt-in on export) ride in the document's metadata; read untrusted, by the caller.
      const block = isObj(parsed.metadata) ? parsed.metadata[AGENT_FILE_VARIABLES_KEY] : undefined;
      return block === undefined ? imported : { ...imported, variablesBlock: block };
    }
    // A document that is not an Agent Spec nor a valid AgentConfig is a Lab builder config.
    if ("component_type" in parsed) {
      return yield* new AgentFileImportError({ reason: read.left.reason, message: read.left.message });
    }
    return labImport(parsed);
  });
