import { fetchModelsForProvider, type FetchModelsResult } from "$lib/framework-models.js";
import type { AgentConfig } from "$lib/types/agent-config.js";

/** Loader for a provider's models; the default is `GET /api/models/:provider`. */
export type ModelsLoader = (provider: string) => Promise<FetchModelsResult>;

/**
 * The model the Lab edit form fills in when an agent has none: the framework's current
 * default for the provider (when it is listed), else the first listed model, else `""`.
 * The panel and every export share this, so they never disagree on the seed.
 */
export function seededModel(r: Pick<FetchModelsResult, "options" | "default">): string {
  const { options, default: def } = r;
  if (options.length === 0) return "";
  return def && options.some((o) => o.value === def) ? def : options[0]!.value;
}

/**
 * Fill a missing model the way the edit form does, so an agent saved without one exports the
 * same `.withModel(...)` from the Saved agents card, the panel and the Lab header.
 * A config that already names a model, or a provider with no listed models, is returned unchanged.
 */
export async function withDefaultModel(config: AgentConfig, load: ModelsLoader = (p) => fetchModelsForProvider(p)): Promise<AgentConfig> {
  if (config.model.trim() || !config.provider.trim()) return config;
  const listed = await load(config.provider).catch(() => undefined);
  const model = listed ? seededModel(listed) : "";
  return model ? { ...config, model } : config;
}
