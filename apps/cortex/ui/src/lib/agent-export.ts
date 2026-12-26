import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { cortexRunsPostBody } from "$lib/cortex-runs-post-body.js";
import { hydrateAgentConfig, type AgentConfig } from "$lib/types/agent-config.js";
import { builderConfigFromAgent, builderDefaults, type BuilderAgentConfig } from "$lib/lab-builder.js";
import { withDefaultModel, type ModelsLoader } from "$lib/export-model.js";
import { settings } from "$lib/stores/settings.js";
import { choicesBody, parsePlanView, type ChoicesView, type VariablesPlanView } from "$lib/variables-transfer.js";

/** A setting the agent runs with in Cortex that the exported code or file does not contain. */
export interface CortexOnlySetting {
  readonly setting: string;
  /** The builder call Cortex applies for it. */
  readonly call: string;
  readonly detail?: string;
}

/** `POST /api/agent-config/source` result. */
export interface AgentSource {
  /** TypeScript from the framework's `agentConfigToSource`. */
  readonly source: string;
  /** Cortex overlay settings the code leaves out. */
  readonly notInCode: readonly CortexOnlySetting[];
  /** Globals the agent references: what "Include referenced variables" would carry. */
  readonly referencedGlobals: ReferencedGlobals;
}

/** How many global variables an export references, split plain and secret (a secret is carried by name only). */
export interface ReferencedGlobals {
  readonly plain: number;
  readonly secret: number;
}

/** `POST /api/agent-config/file` result. */
export interface AgentFile {
  /** Open Agent Spec `Agent` document from the framework's `agentConfigToAgentSpec`. */
  readonly document: Record<string, unknown>;
  /** Cortex overlay settings the file leaves out. */
  readonly notInFile: readonly CortexOnlySetting[];
  readonly referencedGlobals: ReferencedGlobals;
}

/** `POST /api/agent-config/import` result: the Builder fields and what did not carry over. */
export interface AgentFileImport {
  /** `agent-spec` (Open Agent Spec), `agent-config` (plain AgentConfig JSON) or `cortex-lab` (a Lab config, old envelope included). */
  readonly format: "agent-spec" | "agent-config" | "cortex-lab";
  readonly fields: Record<string, unknown>;
  /** Code tools the file declares; their code is not in the file. */
  readonly requiredTools: readonly string[];
  /** Secret references left empty (Cortex never reads secrets from a file). */
  readonly missingSecrets: readonly string[];
  /** Fields in the file with no setting here. */
  readonly ignored: readonly string[];
  /** The file's model endpoint, when it sets one. */
  readonly llmUrl?: string;
  /** MCP servers in the file with no saved server of the same name (not attached). */
  readonly unmatchedMcpServers: readonly string[];
  /** Settings the file set that send run data off the machine (telemetry upload, Cortex URL), left out. */
  readonly droppedTelemetry: readonly string[];
  /** The plan for the file's variables (the same block every import shows); absent when the file uses none. */
  readonly variablesPlan?: VariablesPlanView;
  /** What saving the variables wrote, when the import applied them. */
  readonly variablesOutcome?: { readonly created: number; readonly overwritten: number };
}

/** Outcome of a server call: the value, or the error to show. */
export type ServerResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** Outcome of {@link fetchAgentSource}. */
export type AgentSourceResult = ServerResult<AgentSource>;

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
const defaultFetch: FetchImpl = (u, i) => fetch(u, i);

/** Settings provider/model only: an export names what the config says, not the saved posture a run would inherit. */
function exportDefaults(): BuilderAgentConfig {
  const { defaultProvider, defaultModel } = settings.get();
  return builderDefaults({ defaultProvider, defaultModel });
}

/**
 * The one normalization every export entry point shares: a stored (sparse, possibly
 * legacy-shaped) or Builder config becomes the full config the Lab edit screen holds
 * (`builderConfigFromAgent` over the Settings defaults, then `hydrateAgentConfig`).
 * Idempotent, so the Saved agents card (raw stored config) and the edit screen
 * (already normalized) export identical code and files.
 */
export function exportableConfig(config: AgentConfig, defaults: BuilderAgentConfig = exportDefaults()): AgentConfig {
  return hydrateAgentConfig({ ...builderConfigFromAgent(defaults, config as BuilderAgentConfig) });
}

/**
 * The name every Export entry point (Saved agents card, Lab header, panel header) gives the
 * agent: its own name, else the config's `agentName`, else `agent`.
 */
export function exportNameOf(name: string | undefined, config: { readonly agentName?: string }): string {
  return name?.trim() || config.agentName?.trim() || "agent";
}

/**
 * Body for `POST /api/agent-config/source` and `/file`: the desk-run body (`cortexRunsPostBody`)
 * without the prompt, named `name` (else the config's own agent name). The config goes
 * through {@link exportableConfig} first, so every caller exports the same thing.
 *
 * @param defaults - Builder defaults to merge under the config (Settings provider/model by default).
 * @param includeVariables - Bundle the referenced non-secret global variables with the export (secrets are never carried). Left out when false.
 */
export function agentSourceBody(
  config: AgentConfig,
  name: string,
  defaults?: BuilderAgentConfig,
  includeVariables = false,
): Record<string, unknown> {
  const full = exportableConfig(config, defaults);
  const { prompt: _prompt, ...body } = cortexRunsPostBody("", full);
  const agentName = name.trim() || full.agentName.trim();
  return { ...body, ...(agentName ? { agentName } : {}), ...(includeVariables ? { includeVariables: true } : {}) };
}

/** POST `body` as JSON; the parsed reply when `accept` takes it, else the server's `error`. */
async function postJson<T>(
  path: string,
  body: unknown,
  accept: (json: Record<string, unknown>) => T | undefined,
  fetchImpl: FetchImpl,
): Promise<ServerResult<T>> {
  try {
    const res = await fetchImpl(`${CORTEX_SERVER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json();
    const obj = typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
    const value = res.ok && obj ? accept(obj) : undefined;
    if (value !== undefined) return { ok: true, value };
    const error = obj?.error;
    return { ok: false, error: typeof error === "string" ? error : `Request failed (${res.status})` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const settingsOf = (v: unknown): readonly CortexOnlySetting[] => (Array.isArray(v) ? (v as CortexOnlySetting[]) : []);
const globalsOf = (v: unknown): ReferencedGlobals => {
  const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return { plain: typeof o.plain === "number" ? o.plain : 0, secret: typeof o.secret === "number" ? o.secret : 0 };
};
const stringsOf =(v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Ask the server for the agent's TypeScript: the framework's own emitter over the
 * AgentConfig Cortex builds from, plus the Cortex-only settings it leaves out.
 */
export async function fetchAgentSource(
  config: AgentConfig,
  name: string,
  fetchImpl: FetchImpl = defaultFetch,
  includeVariables = false,
  models?: ModelsLoader,
): Promise<AgentSourceResult> {
  return postJson(
    "/api/agent-config/source",
    agentSourceBody(await withDefaultModel(exportableConfig(config), models), name, undefined, includeVariables),
    (j) => (typeof j.source === "string" ? { source: j.source, notInCode: settingsOf(j.notInCode), referencedGlobals: globalsOf(j.referencedGlobals) } : undefined),
    fetchImpl,
  );
}

/**
 * Ask the server for the agent file: an Open Agent Spec document from the framework's
 * `agentConfigToAgentSpec` over the AgentConfig Cortex builds from, plus the
 * Cortex-only settings it leaves out.
 */
export async function fetchAgentFile(
  config: AgentConfig,
  name: string,
  fetchImpl: FetchImpl = defaultFetch,
  includeVariables = false,
  models?: ModelsLoader,
): Promise<ServerResult<AgentFile>> {
  return postJson(
    "/api/agent-config/file",
    agentSourceBody(await withDefaultModel(exportableConfig(config), models), name, undefined, includeVariables),
    (j) =>
      typeof j.document === "object" && j.document !== null && !Array.isArray(j.document)
        ? { document: j.document as Record<string, unknown>, notInFile: settingsOf(j.notInFile), referencedGlobals: globalsOf(j.referencedGlobals) }
        : undefined,
    fetchImpl,
  );
}

const FORMATS: ReadonlySet<string> = new Set(["agent-spec", "agent-config", "cortex-lab"]);

/**
 * Read an agent file on the server: an Open Agent Spec document, a plain AgentConfig
 * JSON, or a Lab config (the old `{ name, config }` envelope included).
 */
export function importAgentFile(
  text: string,
  fetchImpl: FetchImpl = defaultFetch,
  variables: { readonly choices?: ChoicesView; readonly apply?: boolean } = {},
): Promise<ServerResult<AgentFileImport>> {
  const plan = (j: Record<string, unknown>): Pick<AgentFileImport, "variablesPlan" | "variablesOutcome"> => {
    const variablesPlan = parsePlanView(j.variablesPlan);
    const o = typeof j.variablesOutcome === "object" && j.variablesOutcome !== null ? (j.variablesOutcome as Record<string, unknown>) : undefined;
    return {
      ...(variablesPlan ? { variablesPlan } : {}),
      ...(o && typeof o.created === "number" ? { variablesOutcome: { created: o.created, overwritten: typeof o.overwritten === "number" ? o.overwritten : 0 } } : {}),
    };
  };
  return postJson(
    "/api/agent-config/import",
    { text, ...(variables.choices ? { variables: choicesBody(variables.choices) } : {}), ...(variables.apply ? { applyVariables: true } : {}) },
    (j) =>
      typeof j.format === "string" && FORMATS.has(j.format) && typeof j.fields === "object" && j.fields !== null
        ? {
            ...plan(j),
            format: j.format as AgentFileImport["format"],
            fields: j.fields as Record<string, unknown>,
            requiredTools: stringsOf(j.requiredTools),
            missingSecrets: stringsOf(j.missingSecrets),
            ignored: stringsOf(j.ignored),
            ...(typeof j.llmUrl === "string" ? { llmUrl: j.llmUrl } : {}),
            unmatchedMcpServers: stringsOf(j.unmatchedMcpServers),
            droppedTelemetry: stringsOf(j.droppedTelemetry),
          }
        : undefined,
    fetchImpl,
  );
}

/** One group of import notes: a plain sentence and the names it is about. */
export interface AgentImportNote {
  readonly label: string;
  readonly items: readonly string[];
}

/** What an import did not carry over, in plain words; empty when everything did. */
export function agentImportNotes(imported: AgentFileImport): AgentImportNote[] {
  const notes: AgentImportNote[] = [];
  const add = (label: string, items: readonly string[]): void => {
    if (items.length > 0) notes.push({ label, items });
  };
  add("Tools defined in code. The file names them but has no code for them, so the agent cannot call them here.", imported.requiredTools);
  add("MCP servers not saved in Cortex. They are not attached; add them under Tools, then pick them in the Builder.", imported.unmatchedMcpServers);
  add("Secrets left empty. Cortex never reads secrets from a file; saved servers and providers use their own.", imported.missingSecrets);
  add(
    "Settings that send run data off this machine, left out so a file cannot choose where your runs report. Add them under All framework options if you want them.",
    imported.droppedTelemetry,
  );
  add("Fields with no setting here, left out.", imported.ignored);
  if (imported.llmUrl) add("The file's model endpoint. Cortex uses the endpoint in Settings · Providers.", [imported.llmUrl]);
  return notes;
}

/** Download file name for an export: `research-bot.ts`, `research-bot.agent.json`. */
export function agentExportFilename(name: string, ext: "ts" | "agent.json"): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
  return `${slug}.${ext}`;
}
