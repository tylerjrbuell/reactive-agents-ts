// File: apps/cli/src/provider-keys.ts
//
// How `rax` finds a provider's API key: the environment first, then the per-user
// key store (`~/.reactive-agents/keys`, shared with Cortex, managed by `rax keys`).
// `rax` acts for the user, so it reads the store by default; the framework itself
// only reads it when a caller opts in (`resolveProviderKey`).
//
// One module for `rax run`, `rax serve` and `rax playground`, so every command
// resolves keys and words the missing-key error the same way.

import {
  PROVIDER_KEY_ENV,
  isKeyedProvider,
  resolveProviderKey,
  type ApiKeyResolution,
  type ResolveApiKeyOptions,
} from "@reactive-agents/llm-provider";
import type { ProviderName } from "@reactive-agents/runtime";

/**
 * Providers that cannot run without a key. `litellm` (optional key) and `ollama`
 * (local, no key) are keyed but not required; `test` has no key at all.
 */
const KEY_REQUIRED = new Set<string>(["anthropic", "openai", "gemini", "groq", "xai"]);

/** True when `provider` cannot run without an API key. */
export function providerNeedsKey(provider: string): boolean {
  return KEY_REQUIRED.has(provider);
}

/**
 * The key resolution for `provider` (env > stored), or `undefined` for a provider
 * the store does not hold keys for (`test`). Never throws.
 */
export function resolveCliProviderKey(
  provider: string,
  opts: ResolveApiKeyOptions = {},
): ApiKeyResolution | undefined {
  return isKeyedProvider(provider) ? resolveProviderKey(provider, opts) : undefined;
}

/** The env variable a provider's key is read from, e.g. `ANTHROPIC_API_KEY`. */
export function providerKeyEnvName(provider: string): string | undefined {
  return isKeyedProvider(provider) ? PROVIDER_KEY_ENV[provider][0] : undefined;
}

/**
 * The usage error for a provider that needs a key and has none, or `undefined`
 * when the key is available (or not needed). The hint names both ways to supply
 * one: the env variable and `rax keys set`.
 */
export function missingProviderKeyError(
  provider: string,
  resolution: ApiKeyResolution | undefined,
): { readonly message: string; readonly detail: string } | undefined {
  if (!providerNeedsKey(provider)) return undefined;
  if (resolution !== undefined && resolution.source !== "none") return undefined;
  const envName = providerKeyEnvName(provider) ?? `${provider.toUpperCase()}_API_KEY`;
  const why =
    resolution?.reason === "unreadable"
      ? ` The stored ${provider} key cannot be decrypted; save it again.`
      : resolution?.reason === "store-error"
        ? ` The key store could not be read: ${resolution.message ?? "unknown error"}.`
        : "";
  return {
    message: `Missing API key: ${envName} is not set and no ${provider} key is stored.${why}`,
    detail:
      `Set it with: export ${envName}=<your-key>  or save it once: rax keys set ${provider}\n` +
      `  No key? --provider test answers with canned text (no model call); --provider ollama runs a local model.`,
  };
}

/** The one builder method this module calls. */
interface ProviderSettable<B> {
  withProvider(provider: ProviderName, config?: { apiKey?: string }): B;
}

/**
 * Hand a stored key to the builder. Only a `stored` resolution changes anything:
 * an env key stays unset on the builder so the adapter reads its env variable as
 * it always has.
 */
export function withStoredProviderKey<B extends ProviderSettable<B>>(
  builder: B,
  provider: ProviderName,
  resolution: ApiKeyResolution | undefined,
): B {
  if (resolution?.source !== "stored") return builder;
  return builder.withProvider(provider, { apiKey: resolution.apiKey });
}

/** One notice line for a stored key in use (mask only), else `undefined`. */
export function storedKeyNotice(provider: string, resolution: ApiKeyResolution | undefined): string | undefined {
  return resolution?.source === "stored" ? `Using stored ${provider} key ${resolution.masked}` : undefined;
}
