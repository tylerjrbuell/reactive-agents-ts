/**
 * Provider-key preflight: a run on a hosted provider with no API key fails in
 * the bootstrap lifecycle phase, before any model call, with one typed error
 * whose message carries the fix.
 *
 * The builder decides once whether the agent needs an environment key
 * ({@link providerKeyCheckFor}) and provides the answer in the agent's runtime
 * as {@link AgentProviderKeyCheck}. The bootstrap phase runs
 * {@link requireProviderKey}, which reads the environment at run start through
 * the build-time read path (`readProviderApiKey`), so a key exported after
 * `build()` still counts. A runtime with no check provided (`createRuntime()`
 * used directly) is never gated.
 *
 * A key from the per-user store reaches an agent only through
 * `.withProvider(p, { useStoredKey: true })`, which puts it in the provider
 * config; this module never reads the store.
 */
import { Context, Effect, Layer, Option } from "effect";
import { providerApiKeyName, readProviderApiKey } from "../build-validation.js";
import { ProviderKeyMissingError } from "../errors.js";

/** Hosted providers: each one needs a key and has no keyless mode. */
const HOSTED_PROVIDERS = ["anthropic", "openai", "gemini", "groq", "xai"] as const;
type HostedProvider = (typeof HOSTED_PROVIDERS)[number];

const isHosted = (provider: string): provider is HostedProvider =>
  (HOSTED_PROVIDERS as readonly string[]).includes(provider);

/** A hosted provider whose key must come from the environment. */
export interface ProviderKeyCheck {
  readonly provider: string;
  readonly envVar: string;
}

/** The agent's {@link ProviderKeyCheck}, provided in its runtime by the builder. */
export class AgentProviderKeyCheck extends Context.Tag("@reactive-agents/runtime/AgentProviderKeyCheck")<
  AgentProviderKeyCheck,
  ProviderKeyCheck
>() {}

export const providerKeyCheckLayer = (check: ProviderKeyCheck): Layer.Layer<AgentProviderKeyCheck> =>
  Layer.succeed(AgentProviderKeyCheck, check);

/** The builder fields that decide whether a run needs an environment key. */
export interface ProviderKeyCheckInput {
  readonly _provider: string;
  readonly _providerConfig?: { readonly apiKey?: string; readonly baseUrl?: string };
  readonly _fallbackConfig?: {
    readonly providers?: readonly string[];
    readonly chain?: readonly {
      readonly provider: string;
      readonly model?: string;
      readonly apiKey?: string;
      readonly baseUrl?: string;
    }[];
  };
  readonly _llmOverrideLayer?: unknown;
}

/**
 * The check a builder's agent needs, or `undefined` when no environment key is
 * required: a keyless or self-hosted provider (`ollama`, `test`, `litellm`,
 * `custom`), a key in the provider config (inline or from the key store), a
 * custom base URL (the endpoint may take no key), a replay LLM, or a fallback
 * chain (another provider can answer).
 */
export const providerKeyCheckFor = (state: ProviderKeyCheckInput): ProviderKeyCheck | undefined => {
  if (!isHosted(state._provider)) return undefined;
  if (state._providerConfig?.apiKey || state._providerConfig?.baseUrl) return undefined;
  if (state._llmOverrideLayer !== undefined) return undefined;
  if ((state._fallbackConfig?.providers?.length ?? 0) > 1) return undefined;
  const chain = state._fallbackConfig?.chain;
  if (
    chain !== undefined &&
    (chain.length > 1 ||
      chain.some(
        (entry) =>
          entry.provider !== state._provider ||
          Boolean(entry.apiKey) ||
          Boolean(entry.baseUrl),
      ))
  ) {
    return undefined;
  }
  const envVar = providerApiKeyName(state._provider);
  return envVar === undefined ? undefined : { provider: state._provider, envVar };
};

/** The one-line message: what is missing and the three ways to fix it. */
export const providerKeyMissingMessage = ({ provider, envVar }: ProviderKeyCheck): string =>
  `Missing ${envVar} for provider "${provider}": no model call was made. ` +
  `Set ${envVar} in your environment or .env, or run \`rax keys set ${provider}\` and build with ` +
  `.withProvider("${provider}", { useStoredKey: true }), or switch to provider "ollama" (local, no key).`;

/**
 * Fail with {@link ProviderKeyMissingError} when the agent's check names an
 * environment variable that is unset or blank now. Passes when no check is
 * provided.
 */
export const requireProviderKey: Effect.Effect<void, ProviderKeyMissingError> = Effect.flatMap(
  Effect.serviceOption(AgentProviderKeyCheck),
  (check) => {
    if (Option.isNone(check)) return Effect.void;
    const key = readProviderApiKey(check.value.provider as Parameters<typeof readProviderApiKey>[0]);
    if (key !== undefined && key.trim() !== "") return Effect.void;
    return Effect.fail(
      new ProviderKeyMissingError({ ...check.value, message: providerKeyMissingMessage(check.value) }),
    );
  },
);
