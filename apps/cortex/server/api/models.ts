/**
 * /api/models — model lists per provider, one code path.
 * - /:provider — `resolveProviderModels` (live discovery merged with framework presets; falls back to presets)
 * - /providers — provider ids derived from the framework `LLMProviderType`
 */
import {
  getProviderDefaultModel,
  priceFor,
  resolveProviderModels,
  resolveCapability,
  LLMProviderType,
  type DiscoveredModel,
  type ListProviderModelsOptions,
  type PriceEntry,
  type ResolvedProviderModels,
} from "@reactive-agents/llm-provider";
import type { ModelPrice } from "@reactive-agents/ui-core";
import { Effect, Option } from "effect";
import { Elysia } from "elysia";
import {
  bearerFetch,
  effectiveOllamaEndpoint,
  isOllamaCloud,
  normalizeOllamaEndpoint,
  OLLAMA_AUTH_MESSAGE,
  OLLAMA_CLOUD_ENDPOINT,
  ollamaListKey,
} from "../services/ollama-cloud.js";
import { toolDisclosureDefaultFor, type DisclosureDefault } from "../services/tool-disclosure-default.js";
import { checkOutboundUrl, noRedirect, type HostResolver } from "../outbound-url.js";
import {
  installedProviderKeyStore,
  providerKeyForAgent,
  storedKeyAppliesToAgents,
} from "../services/provider-key-store.js";

/** One model in the `/api/models/:provider` response. */
export interface ModelEntry {
  readonly name: string;
  readonly label: string;
  readonly source: "live" | "preset";
  /**
   * Exact origin of the row (framework `DiscoveredModel.listedBy`): `live` = the
   * provider's list just now; `static` = framework presets; `price-book` = a model
   * id the bundled PriceBook prices, listed only when the live list failed (not
   * confirmed available). Absent when the framework did not set it.
   */
  readonly listedBy?: "live" | "static" | "price-book";
  /** true/false from the framework (or Ollama api/show); null = unknown. */
  readonly supportsThinking: boolean | null;
  /** Tool disclosure a run gets on this model when none is set: the framework's per-tier default. */
  readonly disclosureDefault: DisclosureDefault;
  /** $/1M token rates from the framework PriceBook; absent = price unknown. Ollama is `source: "local"`, $0. */
  readonly price?: ModelPrice;
}

/**
 * The display price of one model: the framework PriceBook (`priceFor`), which is
 * the price the agent's calls are billed at. Cortex sets no user pricing
 * registry on agents (no `pricingRegistry` in its config path), so none is passed
 * here either; when it gains one, pass the same registry so the shown price is
 * the billed price.
 */
export function modelPriceOf(provider: string, model: string): ModelPrice | undefined {
  const entry: PriceEntry | undefined = Option.getOrUndefined(priceFor(provider, model));
  if (entry === undefined) return undefined;
  return {
    input: entry.input,
    output: entry.output,
    ...(entry.cacheRead !== undefined ? { cacheRead: entry.cacheRead } : {}),
    ...(entry.tiers !== undefined && entry.tiers.length > 0
      ? {
          tiers: entry.tiers.map((t) => ({
            minPromptTokens: t.minPromptTokens,
            ...(t.input !== undefined ? { input: t.input } : {}),
            ...(t.output !== undefined ? { output: t.output } : {}),
            ...(t.cacheRead !== undefined ? { cacheRead: t.cacheRead } : {}),
          })),
        }
      : {}),
    source: entry.source,
    ...(entry.asOf !== undefined ? { asOf: entry.asOf } : {}),
    ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
  };
}

/** Response of `GET /api/models/:provider`. */
export interface ModelsResponse {
  readonly models: readonly ModelEntry[];
  /** False when the provider could not be asked; `models` is then the known list (presets, then PriceBook ids). */
  readonly live: boolean;
  /** Why discovery failed (present when `live` is false and a fetch was needed). */
  readonly error?: { readonly reason: string; readonly message: string };
  /** Framework provider-default model id, or null. */
  readonly default: string | null;
}

/** Injectable seams (tests run with no keys and no network). */
export interface ModelsDeps {
  readonly resolve: (provider: string, opts: ListProviderModelsOptions) => Promise<ResolvedProviderModels>;
  readonly fetch: typeof fetch;
  /** DNS resolver for the endpoint check (default: the system resolver); tests inject one. */
  readonly resolveHost?: HostResolver;
  /** Environment used to report whether a provider key is set (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Keys saved in Settings · Providers. `forAgent` is the key agents get (used for the
   * model list); `has` says one is stored (for `keyConfigured`). Default: the server's
   * installed key store.
   */
  readonly storedKeys?: {
    readonly forAgent: (provider: string) => string | undefined;
    readonly stored?: (provider: string) => string | undefined;
    readonly has: (provider: string) => boolean;
  };
}

const installedStoredKeys: NonNullable<ModelsDeps["storedKeys"]> = {
  forAgent: (p) => providerKeyForAgent(p),
  stored: (p) => installedProviderKeyStore()?.storedKey(p),
  // Counts only where the key reaches agents (keyConfigured says whether runs can work).
  has: (p) => storedKeyAppliesToAgents(p) && installedProviderKeyStore()?.storedKey(p) !== undefined,
};

const defaultDeps: ModelsDeps = {
  resolve: (provider, opts) => Effect.runPromise(resolveProviderModels(provider, opts)),
  fetch,
  storedKeys: installedStoredKeys,
};

/** Env vars that hold each hosted provider's key; providers absent here need none. */
const KEY_ENV: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
};

/** Response of `GET /api/models/capability`. */
export interface ModelCapabilityResponse {
  readonly provider: string;
  readonly model: string;
  readonly maxContextTokens: number;
  readonly recommendedNumCtx: number;
  readonly maxOutputTokens: number;
  readonly supportsThinking: boolean;
  readonly supportsVision: boolean;
  readonly supportsPromptCaching: boolean;
  readonly toolCallDialect: string;
  readonly tier: string;
  /** Where the numbers came from: a cache or probe hit, the shipped table, or a conservative fallback. */
  readonly source: string;
  /** true/false for hosted providers; null when the provider needs no key. */
  readonly keyConfigured: boolean | null;
  /** $/1M token rates (framework PriceBook); absent = price unknown. */
  readonly price?: ModelPrice;
}

/** Framework capability for one (provider, model) plus whether the provider's key is set. */
export function buildCapabilityResponse(
  provider: string,
  model: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  hasStoredKey: (provider: string) => boolean = () => false,
): ModelCapabilityResponse {
  const cap = resolveCapability(provider, model);
  const keys = KEY_ENV[provider];
  return {
    provider,
    model,
    maxContextTokens: cap.maxContextTokens,
    recommendedNumCtx: cap.recommendedNumCtx,
    maxOutputTokens: cap.maxOutputTokens,
    supportsThinking: cap.supportsThinkingMode,
    supportsVision: cap.supportsVision,
    supportsPromptCaching: cap.supportsPromptCaching,
    toolCallDialect: cap.toolCallDialect,
    tier: cap.tier,
    source: cap.source,
    keyConfigured: keys ? keys.some((k) => Boolean(env[k])) || hasStoredKey(provider) : null,
    ...withPrice(provider, model),
  };
}

const withPrice = (provider: string, model: string): { price?: ModelPrice } => {
  const price = modelPriceOf(provider, model);
  return price ? { price } : {};
};

/** One selectable LLM provider in Cortex pickers. */
export interface ProviderInfo {
  readonly id: string;
  readonly label: string;
  /** Runs on the user's machine / network (no hosted API key). */
  readonly local: boolean;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  ollama: "Ollama (local)",
  litellm: "LiteLLM",
  groq: "Groq",
  xai: "xAI",
  bedrock: "Amazon Bedrock",
  test: "Test (deterministic)",
};
/** Providers with no per-token bill (also read by `services/budget-evaluator.ts`: never counted, never blocked). */
export const LOCAL_PROVIDERS: ReadonlySet<string> =new Set(["ollama", "litellm", "test"]);

/**
 * Providers Cortex can run: every framework `LLMProviderType` literal except `custom`
 * (matching runtime `ProviderNameSchema`), plus the deterministic `test` provider.
 * A new framework provider shows up here with no Cortex edit.
 */
export function listProviders(): readonly ProviderInfo[] {
  // "ai-sdk" needs a model instance (code), which a serialized Cortex agent config cannot carry.
  const ids = [...LLMProviderType.literals.filter((p) => p !== "custom" && p !== "ai-sdk"), "test"];
  return ids.map((id) => ({ id, label: PROVIDER_LABELS[id] ?? id, local: LOCAL_PROVIDERS.has(id) }));
}

/** Ollama reports a model's capabilities (`completion`, `tools`, `thinking`, …) via /api/show. Cached per endpoint + model name. */
const ollamaThinkingCache = new Map<string, boolean | null>();
async function ollamaSupportsThinking(doFetch: typeof fetch, baseUrl: string, name: string): Promise<boolean | null> {
  const key = `${baseUrl}|${name}`;
  const hit = ollamaThinkingCache.get(key);
  if (hit !== undefined) return hit;
  let result: boolean | null = null;
  try {
    const res = await doFetch(`${baseUrl}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: name }),
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const show = (await res.json()) as { capabilities?: unknown };
      if (Array.isArray(show.capabilities)) result = show.capabilities.includes("thinking");
    }
  } catch {
    /* unreachable or slow: leave unknown, do not cache */
    return null;
  }
  ollamaThinkingCache.set(key, result);
  return result;
}


const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const stripSlash = (u: string): string => u.replace(/\/+$/, "");

/** True when a caller-supplied litellm endpoint is http(s) and configured or loopback. */
export function isAllowedLitellmEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const configured = process.env.LITELLM_BASE_URL?.trim();
  if (configured && stripSlash(endpoint) === stripSlash(configured)) return true;
  return LOOPBACK_HOSTS.has(url.hostname);
}

/** Thrown-free signal for a rejected endpoint. */
const BAD_ENDPOINT = { error: "endpoint not allowed" } as const;

/**
 * Resolve one provider's model list. Ollama models additionally get the
 * per-model `api/show` thinking probe (the capability table can't know local tags).
 */
export async function buildModelsResponse(
  rawProvider: string,
  endpoint: string | undefined,
  deps: ModelsDeps = defaultDeps,
): Promise<ModelsResponse> {
  const isCloudAlias = rawProvider === "ollama-cloud";
  const provider = isCloudAlias ? "ollama" : rawProvider;
  const baseUrl = isCloudAlias
    ? OLLAMA_CLOUD_ENDPOINT
    : provider === "ollama"
      ? endpoint || effectiveOllamaEndpoint()
      : provider === "litellm"
        ? endpoint || undefined
        : undefined;
  const apiKey = deps.storedKeys?.forAgent(provider);
  const storedOllamaKey =
    provider === "ollama" && baseUrl && isOllamaCloud(baseUrl)
      ? (deps.storedKeys?.stored?.("ollama") ?? apiKey)
      : apiKey;
  // Ollama Cloud: the framework's Ollama model listing sends no auth header (gap, reported), so the
  // bearer rides a fetch that adds it for the configured host or Ollama Cloud only (`ollamaListKey`).
  // Discovery never follows a redirect: a 3xx must not move the request (or the bearer) to another host.
  const plainFetch = noRedirect(deps.fetch);
  const ollamaKey = provider === "ollama" && baseUrl ? ollamaListKey(baseUrl, storedOllamaKey) : undefined;
  const listFetch = ollamaKey && baseUrl ? bearerFetch(baseUrl, ollamaKey, plainFetch) : plainFetch;
  const resolved = await deps.resolve(provider, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    fetch: listFetch,
  });
  const toEntry = async (m: DiscoveredModel): Promise<ModelEntry> => ({
    name: m.id,
    label: m.label,
    source: m.source,
    ...(m.listedBy !== undefined ? { listedBy: m.listedBy } : {}),
    supportsThinking:
      provider === "ollama" && m.source === "live" && baseUrl
        ? await ollamaSupportsThinking(listFetch, baseUrl, m.id)
        : m.supportsThinking,
    disclosureDefault: toolDisclosureDefaultFor(provider, m.id),
    ...withPrice(provider, m.id),
  });
  const models = await Promise.all(resolved.models.map(toEntry));
  return {
    models,
    live: resolved.live,
    ...(resolved.error
      ? {
          error:
            provider === "ollama" && /\b40[13]\b|unauthori[sz]ed/i.test(resolved.error.message)
              ? { reason: "unauthorized", message: OLLAMA_AUTH_MESSAGE }
              : { reason: resolved.error.reason, message: resolved.error.message },
        }
      : {}),
    // Cortex does not hardcode a default; the UI seeds from the framework's current one.
    default: getProviderDefaultModel(provider) ?? null,
  };
}

/** Build the models router; `deps` lets tests inject discovery and fetch. */
export function createModelsRouter(deps: ModelsDeps = defaultDeps) {
  const forProvider = async (
    raw: string | undefined,
    endpoint: string | undefined,
    set: { status?: number | string },
  ) => {
    const provider = decodeURIComponent(raw ?? "").trim();
    const ep = endpoint?.trim() || undefined;
    if (provider === "litellm" && ep !== undefined && !isAllowedLitellmEndpoint(ep)) {
      set.status = 400;
      return BAD_ENDPOINT;
    }
    // A caller-supplied Ollama endpoint is fetched server-side: same rule as the saved setting
    // (http(s), no credentials, no link-local / metadata host, including via DNS).
    if (provider === "ollama" && ep !== undefined) {
      const normalized = normalizeOllamaEndpoint(ep);
      const checked = normalized === undefined ? undefined : await checkOutboundUrl(normalized, deps.resolveHost);
      if (normalized === undefined || checked === undefined || !checked.ok) {
        set.status = 400;
        return BAD_ENDPOINT;
      }
      return buildModelsResponse(provider, normalized, deps);
    }
    return buildModelsResponse(provider, ep, deps);
  };
  const endpointOf = (q: unknown): string | undefined =>
    typeof q === "object" && q !== null && "endpoint" in q && typeof q.endpoint === "string" ? q.endpoint : undefined;
  return new Elysia({ prefix: "/api/models" })
    .get("/providers", () => ({ providers: listProviders() }))
    .get("/capability", ({ query, set }) => {
      const provider = typeof query.provider === "string" ? query.provider.trim() : "";
      const model = typeof query.model === "string" ? query.model.trim() : "";
      if (!provider || !model) {
        set.status = 400;
        return { error: "provider and model are required" };
      }
      return buildCapabilityResponse(provider, model, deps.env ?? process.env, deps.storedKeys?.has);
    })
    .get("/:provider", ({ params, query, set }) => forProvider(params.provider, endpointOf(query), set));
}

export const modelsRouter = createModelsRouter();
