/**
 * Settings -> provider model list links. Which Settings rows link to `/models/<provider>`,
 * and what the provider page says when it has no models to list.
 * Rendering: `components/settings/ProviderKeysPanel.svelte`, `OllamaEndpointRow.svelte`,
 * `routes/settings/+page.svelte`, `routes/models/[provider]/[...model]/+page.svelte`.
 */
import { providerHref } from "./model-link.js";
import { OLLAMA_CLOUD_ENDPOINT } from "./ollama-endpoint.js";
import { isWebSearchKey, VOICE_KEY_IDS } from "./provider-keys.js";

/** Key-store ids that are not LLM providers (they have no model list). */
const NON_LLM_KEY_IDS: readonly string[] = ["typesafe", ...VOICE_KEY_IDS];

/** True when a key-store id is an LLM provider with a model list page. */
export function isLlmProviderId(id: string): boolean {
  return id.length > 0 && !isWebSearchKey(id) && !NON_LLM_KEY_IDS.includes(id);
}

/** Href of a provider's model list for a Settings row, or null when the row is not an LLM provider. */
export function providerModelsLink(id: string): string | null {
  return isLlmProviderId(id) ? providerHref(id) : null;
}

/**
 * Href of a provider-key row's Models button: for `"ollama"` (the "Ollama Cloud (API key)" row),
 * targets Ollama Cloud explicitly so it never lists local Ollama models.
 */
export function providerKeyModelsLink(id: string): string | null {
  if (!isLlmProviderId(id)) return null;
  if (id === "ollama") return ollamaEndpointModelsLink(OLLAMA_CLOUD_ENDPOINT);
  return providerHref(id);
}

/** Href of the Ollama models list for a given endpoint value (blank = default/local). */
export function ollamaEndpointModelsLink(endpoint: string): string {
  const ep = endpoint.trim();
  return ep ? `${providerHref("ollama")}?endpoint=${encodeURIComponent(ep)}` : providerHref("ollama");
}

/** What the provider page shows when it lists no models: a message and the next step. */
export interface EmptyProviderState {
  readonly text: string;
  readonly action: { readonly label: string; readonly href: string } | null;
}

/** Empty-list copy for a provider page. `keyEnv` is the provider's key variable (undefined for local ones). */
export function emptyProviderState(p: {
  readonly provider: string;
  readonly keyEnv?: string | undefined;
  readonly error?: string | undefined;
}): EmptyProviderState {
  const reason = p.error ? ` (${p.error})` : "";
  if (p.keyEnv) {
    return {
      text: `No models listed for ${p.provider}${reason}. Add a key: ${p.keyEnv} in the server's environment, or save one in Settings.`,
      action: { label: "Add a key in Settings", href: "/settings#providers" },
    };
  }
  if (p.provider === "ollama" || p.provider === "litellm") {
    return {
      text: `No models listed for ${p.provider}${reason}. Check that the server is running and its endpoint is right.`,
      action: { label: "Open endpoint settings", href: "/settings#providers" },
    };
  }
  return { text: `No models listed for ${p.provider}${reason}.`, action: null };
}
