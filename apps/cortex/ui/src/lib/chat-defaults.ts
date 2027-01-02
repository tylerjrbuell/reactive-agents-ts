import { defaultConfig, type AgentConfig } from "./types/agent-config.js";
import { cortexRunsPostBody } from "./cortex-runs-post-body.js";
import { effectiveToolsEnabled } from "./tool-selection.js";
import { fetchModelsForProvider, type FetchModelsResult } from "./framework-models.js";
import { loadProviders, type ProviderOption } from "./providers.js";
import { loadProviderBlocks, type ProviderBlocks } from "./chat-provider-pick.js";
import type { CortexSettings } from "./stores/settings.js";
import { normalizeToolPosture } from "./tool-posture.js";

/** Optional dependency overrides for {@link freshChatPayload} (used in unit tests). */
export interface FreshChatDeps {
  readonly loadBlocks?: () => Promise<ProviderBlocks>;
  readonly loadProviderList?: () => Promise<readonly ProviderOption[]>;
  readonly fetchModels?: (provider: string, ollamaEndpoint?: string) => Promise<FetchModelsResult>;
}

/**
 * Chats start with memory and every optional meta-tool off: history carries context, and cross-run
 * memory can suppress tool use. An oversized tool result is saved to a file that `file-read` reads
 * back, so a chat needs no `recall`. Plan mode, `longHorizon` and the builder's toggle turn `todo` on.
 */
export const chatDefaultConfig = (): AgentConfig => ({
  ...defaultConfig(),
  memory: { working: false, episodic: false, semantic: false },
  metaTools: { enabled: true, brief: false, find: false, pulse: false, recall: false, harnessSkill: false, todo: false },
});

/**
 * Body for a chat session created without the config modal: `toolPosture: "auto"`,
 * the user's saved default provider and model (falling back cleanly to the first
 * configured available non-test provider when the saved default is unavailable, and
 * to that provider's default model when none is set), memory off, thinking and tool
 * calls streamed, auto-naming on. Same shape as the modal's payload.
 */
export async function freshChatPayload(
  s: Pick<CortexSettings, "defaultProvider" | "defaultModel" | "ollamaEndpoint"> &
    Partial<Pick<CortexSettings, "defaultToolPosture">>,
  deps: FreshChatDeps = {},
): Promise<Record<string, unknown>> {
  const getBlocks = deps.loadBlocks ?? (() => loadProviderBlocks());
  const getProviders = deps.loadProviderList ?? (() => loadProviders());
  const getModels = deps.fetchModels ?? fetchModelsForProvider;

  const blocks = await getBlocks().catch((): ProviderBlocks => ({}));
  let provider = s.defaultProvider;
  let model = s.defaultModel.trim();

  if (provider in blocks) {
    const providers = await getProviders().catch((): readonly ProviderOption[] => []);
    const available = providers.find((p) => p.id !== "test" && !(p.id in blocks));
    if (available) {
      provider = available.id;
      model = "";
    }
  }

  if (!model) {
    const listed = await getModels(provider, provider === "ollama" ? (s.ollamaEndpoint ?? undefined) : undefined).catch(() => undefined);
    model = listed?.default ?? listed?.options[0]?.value ?? "";
  }
  const cfg: AgentConfig = { ...chatDefaultConfig(), provider, model };
  const { prompt: _prompt, ...typed } = cortexRunsPostBody("", cfg);
  return {
    ...typed,
    toolPosture: normalizeToolPosture(s.defaultToolPosture, "auto"),
    enableTools: effectiveToolsEnabled(cfg, undefined),
    autoName: true,
    streamReasoningSteps: false,
  };
}
