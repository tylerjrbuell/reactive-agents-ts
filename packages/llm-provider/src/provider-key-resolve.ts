/**
 * Which API key an agent gets for a provider: the environment first, then the per-user
 * key store (`provider-key-store.ts`).
 *
 * Precedence is env > stored. When the env has a key the resolution carries no key
 * (`apiKey: undefined`), so `.withProvider(p, { apiKey })` stays unset and the adapter reads
 * its env variable exactly as it always has. Only a stored key is handed out, and only here.
 *
 * Reading the store is explicit: call {@link resolveProviderKey} (or opt in through the
 * builder) and nothing else reads `~/.reactive-agents/keys`.
 *
 * @example
 * ```ts
 * import { resolveProviderKey } from "@reactive-agents/llm-provider";
 *
 * const agent = await ReactiveAgents.create()
 *   .withProvider("anthropic", { apiKey: resolveProviderKey("anthropic").apiKey })
 *   .build();
 * ```
 */
import { Either } from "effect";
import { ambientKeyAllowed, resolveOllamaEndpoint } from "./ollama-endpoint.js";
import {
  maskKey,
  openProviderKeyStore,
  revealStoredKey,
  type ProviderKeyStore,
} from "./provider-key-store.js";

/**
 * Providers whose key the store can supply, with the env variables the framework's adapter
 * reads for it (same names as `readLLMConfigFromEnv`).
 */
export const PROVIDER_KEY_ENV = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  gemini: ["GOOGLE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  litellm: ["LITELLM_API_KEY"],
  ollama: ["OLLAMA_API_KEY"],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** A provider whose key {@link resolveProviderKey} can resolve. */
export type KeyedProvider = keyof typeof PROVIDER_KEY_ENV;

/** True when `provider` is a {@link KeyedProvider}. */
export const isKeyedProvider = (provider: string): provider is KeyedProvider =>
  Object.prototype.hasOwnProperty.call(PROVIDER_KEY_ENV, provider);

/** Why a resolution carries no key. */
export type NoKeyReason =
  /** Neither the env nor the store has one. */
  | "no-key"
  /** A stored entry exists but cannot be decrypted (secret key replaced, file edited, entry moved). */
  | "unreadable"
  /** The store could not be read (I/O error, corrupt file); `message` says which. */
  | "store-error"
  /** An Ollama key is stored but the endpoint is loopback or cleartext http: not sent. */
  | "withheld";

/**
 * Where the key for one id comes from. `apiKey` is set only for `source: "stored"`; it is
 * non-enumerable, so `JSON.stringify`, spreads and log formatters do not print it.
 */
export type ApiKeyResolution =
  | { readonly id: string; readonly source: "env"; readonly envName: string; readonly apiKey: undefined }
  | { readonly id: string; readonly source: "stored"; readonly masked: string; readonly apiKey: string }
  | {
      readonly id: string;
      readonly source: "none";
      readonly reason: NoKeyReason;
      readonly message?: string;
      readonly apiKey: undefined;
    };

/** Options for {@link resolveApiKey} and {@link resolveProviderKey}. */
export interface ResolveApiKeyOptions {
  /** Environment read for env keys (default `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Store to read (default `openProviderKeyStore({ env })`, i.e. `~/.reactive-agents/keys`). */
  readonly store?: ProviderKeyStore;
  /**
   * Honour an entry's saved `preferStored` choice (stored key over env). Default false: env
   * wins. For hosts with a "use stored key" setting, e.g. Cortex.
   */
  readonly honorPreferStored?: boolean;
  /** Ollama only: the endpoint the key would go to (default `resolveOllamaEndpoint()`). */
  readonly ollamaEndpoint?: string;
}

function stored(id: string, key: string): ApiKeyResolution {
  const r: ApiKeyResolution = { id, source: "stored", masked: maskKey(key), apiKey: key };
  Object.defineProperty(r, "apiKey", { enumerable: false });
  return r;
}

/**
 * Resolve the key for any store id with its env variables (env > stored). The seam for keys
 * that are not LLM providers, e.g. web-search keys: `resolveApiKey("websearch-tavily", ["TAVILY_API_KEY"])`.
 * Never throws; a store failure resolves to `source: "none"`.
 */
export function resolveApiKey(
  id: string,
  envNames: readonly string[],
  opts: ResolveApiKeyOptions = {},
): ApiKeyResolution {
  const env = opts.env ?? process.env;
  const envName = envNames.find((name) => (env[name]?.trim() ?? "").length > 0);
  // Env wins without touching the store, unless the host honours a saved preferStored choice.
  if (envName !== undefined && opts.honorPreferStored !== true) return { id, source: "env", envName, apiKey: undefined };
  const revealed = revealStoredKey(opts.store ?? openProviderKeyStore({ env }), id);
  if (envName !== undefined) {
    const preferStored = Either.isRight(revealed) && revealed.right.key !== undefined && revealed.right.preferStored;
    if (!preferStored) return { id, source: "env", envName, apiKey: undefined };
  }
  if (Either.isLeft(revealed)) {
    return { id, source: "none", reason: "store-error", message: revealed.left.message, apiKey: undefined };
  }
  const entry = revealed.right;
  if (entry.key === undefined) {
    return { id, source: "none", reason: entry.unreadable ? "unreadable" : "no-key", apiKey: undefined };
  }
  return stored(id, entry.key);
}

/**
 * The key an agent gets for `provider`: env first (resolution carries no key; the adapter
 * reads env itself), else the per-user stored key. A stored Ollama key is withheld unless the
 * endpoint is https and not loopback (the rule `OLLAMA_API_KEY` already follows).
 *
 * @example
 * ```ts
 * .withProvider("openai", { apiKey: resolveProviderKey("openai").apiKey })
 * ```
 */
export function resolveProviderKey(provider: KeyedProvider, opts: ResolveApiKeyOptions = {}): ApiKeyResolution {
  const r = resolveApiKey(provider, PROVIDER_KEY_ENV[provider], opts);
  if (provider === "ollama" && r.source === "stored" && !ambientKeyAllowed(opts.ollamaEndpoint ?? resolveOllamaEndpoint())) {
    return {
      id: provider,
      source: "none",
      reason: "withheld",
      message: "stored Ollama key not sent: the endpoint is loopback or cleartext http",
      apiKey: undefined,
    };
  }
  return r;
}
