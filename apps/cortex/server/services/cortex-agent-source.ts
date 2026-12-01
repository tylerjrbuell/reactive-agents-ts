/**
 * Cortex agent config → TypeScript ("Export as code").
 *
 * The code is the framework's own `agentConfigToSource` over the same AgentConfig
 * `buildCortexAgent` builds from (`cortexParamsToAgentConfig`), so the exported
 * chain and the live agent start from one config. Cortex keeps no emitter.
 *
 * `buildCortexAgent` then applies an overlay of the few builder calls that have
 * no AgentConfig form (host tool code, the test scenario, Cortex's trace dir, the
 * a saved key). Those cannot be
 * in the exported code, so
 * {@link cortexOnlySettings} lists each one that is set, in plain words, and the
 * export shows the list beside the code. `CORTEX_OVERLAY_CALLS` names every
 * overlay call; `cortex-agent-source.test.ts` fails when `build-cortex-agent.ts`
 * gains a `.with*` call that is not in it.
 *
 * Secrets: a key saved in Settings · Providers is applied by the overlay and is
 * never in the AgentConfig, so it cannot reach the code; the note names the env
 * variable to set instead. MCP `env` / `headers` values print as `process.env`
 * references (framework redaction).
 */
import { agentConfigToSource, type AgentConfig } from "@reactive-agents/runtime";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { cortexParamsToAgentConfig } from "./cortex-to-agent-config.js";
import { KEYED_PROVIDER_ENV, providerKeyForAgent } from "./provider-key-store.js";
import { parseCortexJudgmentConfig, TYPESAFE_KEY_ID } from "./cortex-judgment.js";
import { WEB_SEARCH_KEY_PROVIDERS } from "./web-search-keys.js";
import { globalsSnapshot } from "./global-variables.js";
import { describeVariableUse, variableRefsOf } from "./variable-usage.js";

/** A setting the agent runs with in Cortex that the exported code does not contain. */
export interface CortexOnlySetting {
  /** What the setting is, in plain words. */
  readonly setting: string;
  /** The builder call Cortex applies for it (add it by hand to match Cortex). */
  readonly call: string;
  /** Extra context: the value, or why it is left out. */
  readonly detail?: string;
}

/** Exported code plus the Cortex-only settings it leaves out. */
export interface CortexAgentSource {
  /** TypeScript module from `agentConfigToSource`. */
  readonly source: string;
  /** Settings Cortex applies on top of the AgentConfig; not in {@link source}. */
  readonly notInCode: readonly CortexOnlySetting[];
}

/**
 * Every builder call `buildCortexAgent` applies after `agentConfigToBuilder`: the
 * true overlays, each with no AgentConfig form. Pinned against the source of
 * `build-cortex-agent.ts`, so a new overlay call must be added here (and to
 * {@link cortexOnlySettings}) or the pin fails.
 */
export const CORTEX_OVERLAY_CALLS: readonly string[] = [
  "withProvider",
  "withTestScenario",
  "withTools",
  "withTracing",
  "withJudgment",
  "withChannels",
];

const list = (xs: readonly string[]): string => xs.join(", ");

/**
 * The Cortex overlay settings `params` turns on, in the order `buildCortexAgent`
 * applies them. Mirrors its conditions; pure apart from reading the installed
 * provider key store (whether a saved key applies, never the key itself).
 */
export function cortexOnlySettings(
  params: BuildCortexAgentParams,
  config: AgentConfig = cortexParamsToAgentConfig(params),
): CortexOnlySetting[] {
  const out: CortexOnlySetting[] = [];
  const add = (setting: string, call: string, detail?: string): void => {
    out.push(detail ? { setting, call, detail } : { setting, call });
  };

  if (providerKeyForAgent(config.provider)) {
    const envName = KEYED_PROVIDER_ENV[config.provider]?.[0];
    add(
      "API key saved in Settings",
      "withProvider",
      envName ? `Not exported. Set ${envName} where the code runs.` : "Not exported.",
    );
  }
  if (config.features?.tools || config.tools) {
    const keyed = WEB_SEARCH_KEY_PROVIDERS.filter((p) => providerKeyForAgent(p.id) !== undefined);
    if (keyed.length > 0) {
      add(
        "Web-search keys saved in Settings",
        "withTools",
        `Not exported. Set ${list(keyed.map((p) => p.env[0] ?? p.id))} where the code runs, or pass webSearch.apiKeys.`,
      );
    }
  }
  if (params.testScenario && params.testScenario.length > 0) add("Scripted test turns", "withTestScenario");
  if ((params.extraTools?.length ?? 0) > 0) {
    add("Host tools", "withTools", list((params.extraTools ?? []).map((t) => t.definition.name)));
  }
  if (params.tracing) add("Run traces", "withTracing", params.tracing.dir);
  if ((params.channelAdapters?.length ?? 0) > 0) {
    add(
      "Messaging channels",
      "withChannels",
      `${(params.channelAdapters ?? []).map((a) => a.platform).join(", ")}. Credentials are not exported; build the adapters in code.`,
    );
  }
  const judgment = parseCortexJudgmentConfig(params.judgment);
  if (judgment) {
    const keyed = providerKeyForAgent(TYPESAFE_KEY_ID) !== undefined;
    add(
      "Judgment backend",
      "withJudgment",
      [
        judgment.backend ?? "default backend",
        judgment.model,
        keyed ? `Saved TypeSafe key not exported. Set ${KEYED_PROVIDER_ENV[TYPESAFE_KEY_ID]?.[0]} where the code runs.` : undefined,
      ]
        .filter((x): x is string => x !== undefined)
        .join(" · "),
    );
  }
  // Global variables the export references stay `{{name}}` text; the target needs its own value.
  for (const use of describeVariableUse(variableRefsOf(config), globalsSnapshot())) {
    if (use.satisfiedBy !== "global") continue;
    add(
      use.secret ? `Secret variable {{secret.${use.name}}}` : `Global variable {{${use.name}}}`,
      "template",
      use.secret
        ? "Needs a value on the target. The secret is never exported; define it there (Lab > Variables) before running."
        : "Resolved from Lab > Variables here; the export keeps the placeholder. Define a variable with this name on the target.",
    );
  }
  // The output schema is plain JSON Schema in the AgentConfig (runtime 7d4664da2), so it is in the code.
  return out;
}

/**
 * TypeScript for the agent `params` describe: the framework's `agentConfigToSource`
 * over `cortexParamsToAgentConfig(params)`, plus the Cortex-only settings it leaves out.
 *
 * @param params - The build params a run, chat or saved agent would build from.
 * @param nameFallback - Agent name when `params.agentName` is blank.
 */
export function cortexAgentSource(params: BuildCortexAgentParams, nameFallback?: string): CortexAgentSource {
  const config = cortexParamsToAgentConfig(params, nameFallback);
  return { source: agentConfigToSource(config), notInCode: cortexOnlySettings(params, config) };
}
