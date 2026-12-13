import { Effect } from "effect";
import { errorMessage } from "@reactive-agents/core";
import { LLMError } from "../errors.js";
import type { LLMProvider } from "../types.js";

type SdkLoaderOverride = (pkgName: string) => Promise<unknown>;

let sdkLoaderOverride: SdkLoaderOverride | null = null;

/**
 * Override optional-peer dynamic imports in unit tests.
 * Always reset with `null` in `afterEach`.
 *
 * @internal exported for unit testing only
 */
export function _setSdkLoaderOverrideForTesting(override: SdkLoaderOverride | null): void {
  sdkLoaderOverride = override;
}

/**
 * Check whether an error thrown by dynamic `import()` means an optional peer
 * SDK package is not installed in the caller's environment.
 */
export function isMissingSdkError(error: unknown, pkgName: string): boolean {
  if (typeof error === "object" && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (
      code === "ERR_MODULE_NOT_FOUND" ||
      code === "MODULE_NOT_FOUND" ||
      code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
    ) {
      return true;
    }
  }
  const msg = errorMessage(error);
  return (
    /cannot find (package|module)|could not resolve|module not found/i.test(msg) &&
    (msg.includes(pkgName) || /cannot find (package|module)|module not found/i.test(msg))
  );
}

/**
 * Actionable install message when an optional provider SDK peer dependency is
 * not installed.
 */
export function missingSdkMessage(pkgName: string, provider: LLMProvider): string {
  return (
    `Install ${pkgName} to use the "${provider}" provider ` +
    `(e.g. \`bun add ${pkgName}\` or \`npm install ${pkgName}\`).`
  );
}

/**
 * Construct a non-retryable tagged {@link LLMError} for a missing optional peer
 * SDK package.
 */
export function missingSdkError(
  pkgName: string,
  provider: LLMProvider,
  cause?: unknown,
): LLMError {
  return new LLMError({
    provider,
    retryable: false,
    message: missingSdkMessage(pkgName, provider),
    ...(cause !== undefined ? { cause: errorMessage(cause) } : {}),
  });
}

/**
 * True when `error` is already a tagged {@link LLMError} (used so provider
 * error normalizers preserve missing-SDK errors verbatim).
 */
export function isTaggedLLMError(error: unknown): error is LLMError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly _tag?: unknown })._tag === "LLMError"
  );
}

/**
 * Dynamically import an optional peer provider SDK, throwing a tagged
 * {@link LLMError} with install instructions when the package is absent.
 */
export async function importProviderSdk<T>(
  pkgName: string,
  provider: LLMProvider,
  load: () => Promise<T>,
): Promise<T> {
  try {
    if (sdkLoaderOverride !== null) {
      return (await sdkLoaderOverride(pkgName)) as T;
    }
    return await load();
  } catch (error) {
    if (isTaggedLLMError(error)) throw error;
    if (isMissingSdkError(error, pkgName)) {
      throw missingSdkError(pkgName, provider, error);
    }
    throw error;
  }
}

/**
 * Effect-native wrapper for dynamically importing an optional peer provider
 * SDK. Fails on the typed Effect error channel with a non-retryable
 * {@link LLMError} naming the package and install command when absent.
 */
export const loadProviderSdk = <T>(
  pkgName: string,
  provider: LLMProvider,
  load: () => Promise<T>,
): Effect.Effect<T, LLMError> =>
  Effect.tryPromise({
    try: () => importProviderSdk(pkgName, provider, load),
    catch: (error) => {
      if (isTaggedLLMError(error)) return error;
      if (isMissingSdkError(error, pkgName)) {
        return missingSdkError(pkgName, provider, error);
      }
      return new LLMError({
        provider,
        retryable: false,
        message: `Failed to load SDK "${pkgName}" for provider "${provider}": ${errorMessage(error)}`,
        cause: errorMessage(error),
      });
    },
  });
