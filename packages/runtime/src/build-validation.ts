import {
  checkOllamaConnection,
  LLM_PROVIDER_NAMES,
  resolveCanonical,
  type LLMProvider,
} from "@reactive-agents/llm-provider";
import { capabilitySourcePreflight } from "@reactive-agents/core";
import { resolveVerbosity, stdoutIsTTY, type VerbosityLevel } from "@reactive-agents/observability";
import type {
  ContractCapability as Capability,
  TaskContract,
} from "@reactive-agents/core";

// Derived from the canonical LLMProviderType union (the source
// `ProviderNameSchema` in agent-config.ts also reads), plus the runtime-side
// "test" provider. A provider added there is known here automatically.
type ProviderName = LLMProvider | "test";

/**
 * Every provider name the provider layer accepts (`createLLMProviderLayer`):
 * the names with a built-in provider layer plus the in-repo `"test"` provider.
 * `"custom"` is not one of them: a user-supplied `LLMService` replaces the
 * service with `.withReplayLLM(layer)` and needs no provider name.
 *
 * This is the provider layer's own list (`LLM_PROVIDER_NAMES`, the one
 * `UnknownProviderError.validProviders` is built from), not a second copy, so
 * the build check and the provider layer cannot disagree.
 */
export const KNOWN_PROVIDER_NAMES: readonly string[] = LLM_PROVIDER_NAMES;

/** Levenshtein distance between two short strings (two-row, deterministic). */
const editDistance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
};

/** A typo is at most this many single-character edits from a known name. */
const MAX_SUGGESTION_DISTANCE = 2;

/**
 * The build-validation message for a provider name the framework does not
 * know, or `undefined` when the name is known. The message names the value,
 * the nearest known name (case-insensitive, within two single-character
 * edits; the first in `KNOWN_PROVIDER_NAMES` order wins a tie), the full list
 * and the `.withProvider()` fix. A name with no near match (which includes
 * `"custom"`) also gets the way to supply an own `LLMService`:
 * `.withReplayLLM(layer)`.
 *
 * @param provider - The name as given to `.withProvider()`; may be any string
 *   from an untyped caller.
 */
export function unknownProviderMessage(provider: string): string | undefined {
  if (KNOWN_PROVIDER_NAMES.includes(provider)) return undefined;
  const given = provider.toLowerCase();
  let nearest: string | undefined;
  let nearestDistance = MAX_SUGGESTION_DISTANCE + 1;
  for (const known of KNOWN_PROVIDER_NAMES) {
    const distance = editDistance(given, known);
    if (distance < nearestDistance) {
      nearest = known;
      nearestDistance = distance;
    }
  }
  return (
    `Unknown provider "${provider}".${nearest ? ` Did you mean "${nearest}"?` : ""} ` +
    `Valid providers: ${KNOWN_PROVIDER_NAMES.join(", ")}. ` +
    `The name selects no provider, so the agent cannot be built.\n` +
    `    Fix: pass a valid name to .withProvider(...)${nearest ? `, e.g. .withProvider("${nearest}")` : ""}.` +
    (nearest
      ? ""
      : ` To run on your own LLMService, replace the service with .withReplayLLM(layer); the provider name is then not checked.`)
  );
}

const PROVIDER_API_KEY_MAP: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GOOGLE_API_KEY",
  litellm: "OPENAI_API_KEY",
  ollama: "OLLAMA_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
};

const PROVIDER_MODEL_PREFIXES: Record<string, string[]> = {
  anthropic: ["claude"],
  openai: ["gpt", "o1", "o3", "chatgpt"],
  gemini: ["gemini"],
  ollama: [],
  litellm: [],
  // Groq serves many families (llama-, qwen/, openai/gpt-oss, moonshotai/,
  // deepseek-) — no single prefix, so skip the model-name heuristic.
  groq: [],
  xai: ["grok"],
  test: ["test"],
};

const NO_KEY_PROVIDERS = new Set(["ollama", "test"]);

/**
 * The SINGLE build-time read path for a provider's API key. Both the
 * validation gate and `logBuildInfo` read through this so the warning/error
 * a user sees and the value the build actually acts on can never disagree.
 * Historically (2026-07-01) this was a split-brain: the provider layer
 * captured the key at module-import time via the then-eager
 * `llmConfigFromEnv`, while validation read `process.env` at build time —
 * deleting a key produced BOTH a "(missing)" warning AND a successful paid
 * call. That gap is now closed at the source (D-2026-09-08-O):
 * `LLMConfigFromEnv` reads `process.env` lazily at layer-build time via
 * `readLLMConfigFromEnv()`, so this function and the provider layer read the
 * same value at the same time by construction, not by convention.
 */
export function readProviderApiKey(provider: ProviderName): string | undefined {
  const keyName = PROVIDER_API_KEY_MAP[provider];
  return keyName ? process.env[keyName] : undefined;
}

/** The env var name that supplies this provider's key, or `undefined` for keyless providers. */
export function providerApiKeyName(provider: ProviderName): string | undefined {
  if (NO_KEY_PROVIDERS.has(provider)) return undefined;
  return PROVIDER_API_KEY_MAP[provider];
}

/**
 * Whether this provider needs an API key to run. `ollama`/`test` are keyless
 * (exempt from fail-fast); `custom` has no mapped key so it is also exempt.
 */
export function providerRequiresApiKey(provider: ProviderName): boolean {
  return providerApiKeyName(provider) !== undefined;
}

/**
 * Typed error thrown by `build()` when the configuration cannot possibly run
 * (missing API key, unknown-for-provider model). Carries the individual
 * failure messages so callers can inspect `error.failures` programmatically
 * instead of parsing the joined `message`. Opt out with `.withLazyValidation()`.
 * An unknown provider name is the one failure no mode defers: it is thrown in
 * default, strict and lazy validation alike.
 */
export class BuildValidationError extends Error {
  readonly _tag = "BuildValidationError" as const;
  readonly failures: readonly string[];
  constructor(failures: readonly string[]) {
    super(
      `Build validation failed:\n${failures.map((e) => `  • ${e}`).join("\n")}`,
    );
    this.name = "BuildValidationError";
    this.failures = failures;
  }
}

export interface BuildValidationResult {
  warnings: string[];
  errors: string[];
  resolvedModel: string;
}

/**
 * Optional task-contract inputs for `validateBuild`. When `contract` is set,
 * the build is also validated against the task's tool + capability floor
 * requirements (realization-plan P2 / Drift S7). The results merge into the
 * SAME `errors[]`/`warnings[]` arrays `validateBuild` already returns, so the
 * existing strict-throw path in `build()` enforces the contract — no parallel
 * enforcement path.
 */
export interface TaskContractValidationInput {
  /** The TaskContract declared via `ReactiveAgentBuilder.withContract()`. */
  readonly contract: TaskContract;
  /**
   * The statically-knowable set of tool names the agent will expose: custom
   * `tools[].definition.name` ∪ resolved builtins ∪ (`shell-execute` if
   * terminal enabled), already narrowed by `allowedTools` if set. Computed by
   * the builder (`builder/contract-tool-set.ts`).
   */
  readonly exposedToolNames: readonly string[];
  /**
   * Whether MCP servers are configured. When true, the exposed-tool set is
   * INCOMPLETE at build time (MCP tools are discovered at buildEffect connect
   * time), so a missing `required` tool is downgraded to a warning even under
   * strict — it cannot be verified statically (avoids false-positive throws on
   * valid MCP-backed production agents).
   */
  readonly hasMcpServers?: boolean;
}

/**
 * Validate a TaskContract against the agent's statically-knowable exposed-tool
 * set and the resolved model capability. Pushes into the provided
 * `errors[]`/`warnings[]` arrays — strict → error, non-strict → warning,
 * mirroring the existing capability-source honesty pattern.
 *
 *  - every `required` tool must be in the exposed set (downgraded to warning
 *    when MCP is configured — see {@link TaskContractValidationInput.hasMcpServers});
 *  - any `forbidden` tool present in the exposed set is an error/warning;
 *  - `modelFloor` (window / thinking / nativeFC) is checked against the
 *    already-resolved Capability (no re-resolution). When the capability is
 *    unavailable (test/custom provider, or no model), the floor cannot be
 *    enforced and is skipped — it does not crash.
 */
export function validateTaskContract(
  contract: TaskContract,
  exposedToolNames: readonly string[],
  resolvedCapability: Capability | undefined,
  hasMcpServers: boolean,
  strict: boolean,
  warnings: string[],
  errors: string[],
): void {
  const exposed = new Set(exposedToolNames);
  const push = (msg: string, demoteToWarning = false) => {
    if (strict && !demoteToWarning) errors.push(msg);
    else warnings.push(msg);
  };

  for (const req of contract.tools) {
    // `required` and `available` both demand the tool be EXPOSED to the LLM
    // (available's contract: "MUST be visible"). `toolsToExpose()` bundles both
    // for the same reason, so the build-time exposure check is identical.
    if (req.kind === "required" || req.kind === "available") {
      if (!exposed.has(req.name)) {
        if (hasMcpServers) {
          push(
            `Task contract ${req.kind === "required" ? "requires" : "expects available"} ` +
              `tool "${req.name}" but it is not in the statically-known ` +
              `exposed-tool set. MCP servers are configured, so it may be ` +
              `provided at connect time — cannot verify statically.`,
            /* demoteToWarning */ true,
          );
        } else {
          push(
            `Task contract ${req.kind === "required" ? "requires" : "expects available"} ` +
              `tool "${req.name}" but it is not exposed to the agent. Register it ` +
              `(e.g. withTools({ builtins: ["${req.name}"] }) or a custom tool) or ` +
              `remove the requirement.`,
          );
        }
      }
    } else if (req.kind === "forbidden") {
      if (exposed.has(req.name)) {
        push(
          `Task contract forbids tool "${req.name}" but it is exposed to the ` +
            `agent. Remove it from the agent's tool set or the contract.`,
        );
      }
    }
  }

  const floor = contract.modelFloor;
  if (floor && resolvedCapability) {
    if (
      typeof floor.window === "number" &&
      resolvedCapability.effectiveWindowChars < floor.window
    ) {
      push(
        `Task contract modelFloor.window (${floor.window} chars) exceeds the ` +
          `resolved model's effective window (${resolvedCapability.effectiveWindowChars} chars) ` +
          `for ${resolvedCapability.provider}/${resolvedCapability.model}.`,
      );
    }
    if (floor.thinking === true && !resolvedCapability.supports.thinking) {
      push(
        `Task contract modelFloor.thinking requires native thinking-mode, but ` +
          `${resolvedCapability.provider}/${resolvedCapability.model} does not support it.`,
      );
    }
    if (floor.nativeFC === true && resolvedCapability.dialect !== "native-fc") {
      push(
        `Task contract modelFloor.nativeFC requires native function-calling, but ` +
          `${resolvedCapability.provider}/${resolvedCapability.model} uses dialect ` +
          `"${resolvedCapability.dialect}".`,
      );
    }
  }
}

export function validateBuild(
  provider: ProviderName,
  model: string | undefined,
  defaultModel: string,
  strict: boolean,
  lazy: boolean,
  taskContract?: TaskContractValidationInput,
  /**
   * An API key supplied inline via `.withProvider(provider, { apiKey })`
   * (`LLMConfig.providerConfig.apiKey`). When present, it satisfies the
   * key requirement even though the provider's own env var
   * (`PROVIDER_API_KEY_MAP`) is unset — `readProviderApiKey()` only reads
   * `process.env` and has no visibility into the builder's runtime
   * override, so without this the "Missing X_API_KEY" error/warning fires
   * incorrectly for a fully-configured OpenAI-compatible endpoint.
   */
  providerApiKeyOverride?: string,
  /**
   * The agent's declared window (`.withModel({ numCtx })`). Lifts a fallback
   * capability to `source: "user"` for THIS agent's PreFlight only (never a
   * process-wide registry row), so a declared window satisfies the gate.
   */
  userNumCtx?: number,
  /**
   * True when the agent's base `LLMService` was replaced with
   * `.withReplayLLM(layer)`. The provider name then selects nothing, so the
   * unknown-provider check does not apply. `.withLayers(...)` does not count:
   * it adds services and the provider layer is still built from the name.
   */
  llmServiceReplaced?: boolean,
): BuildValidationResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const resolvedModel = model ?? defaultModel;
  let resolvedCapability: Capability | undefined;

  // Unknown provider name (a typo such as "antropic", from an untyped caller
  // or a cast). An error in every validation mode, never a warning: the
  // provider layer fails on the name whatever the mode, so lazy validation
  // has nothing to defer. Failing here gives `build()` one typed
  // BuildValidationError carrying the nearest-match hint.
  const unknownProvider = llmServiceReplaced ? undefined : unknownProviderMessage(provider);
  if (unknownProvider) errors.push(unknownProvider);

  // Missing API key and unknown-for-provider model are WARNINGS by default
  // (build succeeds; the run() error boundary surfaces a clean typed failure if
  // the agent is actually invoked without a key). This preserves the common
  // "build to inspect config" pattern and keyless CI runs. `.withStrictValidation()`
  // promotes them to hard build errors for callers who want fail-fast; an
  // explicit `.withLazyValidation()` always keeps them as warnings even under
  // strict. Keyless providers (ollama/test/custom) are exempt from the key gate.
  const failFast = strict && !lazy;
  if (providerRequiresApiKey(provider) && !providerApiKeyOverride) {
    const keyName = providerApiKeyName(provider)!;
    if (!readProviderApiKey(provider)) {
      const msg =
        `Missing ${keyName} for provider "${provider}" — the agent cannot run without it.\n` +
        `    Fix: set ${keyName} in your environment or .env file, or ` +
        `switch providers (e.g. .withProvider("ollama") for local models or .withProvider("test") for tests). ` +
        `(.withStrictValidation() makes this a hard build error.)`;
      if (failFast) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  if (model && provider !== "ollama" && provider !== "litellm" && provider !== "test") {
    const prefixes = PROVIDER_MODEL_PREFIXES[provider] ?? [];
    if (prefixes.length > 0) {
      const modelLower = model.toLowerCase();
      const matches = prefixes.some((p) => modelLower.startsWith(p));
      if (!matches) {
        const msg =
          `Model "${model}" is not a recognized model for provider "${provider}" ` +
          `(expected a model starting with: ${prefixes.join(", ")}).\n` +
          `    Fix: use a ${provider} model (e.g. one starting with "${prefixes[0]}"), ` +
          `or switch providers with .withProvider(...). ` +
          `(.withStrictValidation() makes this a hard build error.)`;
        if (failFast) {
          errors.push(msg);
        } else {
          warnings.push(msg);
        }
      }
    }
  }

  // Capability-source honesty gate — runtime consumer of the canonical PreFlight
  // contract (`@reactive-agents/core` contracts/preflight.ts), shared with the
  // bench gate. When the canonical resolver finds no probe/cache/static-table
  // entry it returns a conservative 2048-ctx fallback that silently under-sizes
  // every downstream context budget (root cause of the 2026-06-02 claude-haiku-4-5
  // baseline regression). Surface it loudly — warning by default, error under
  // strictValidation — rather than running silently degraded (anti-mission #4).
  // `provider: "test"`/"custom" are exempt (no real capability to resolve).
  if (model && provider !== "test" && provider !== "custom") {
    const cap = resolveCanonical(provider, model, { userNumCtx });
    resolvedCapability = cap;
    const violation = capabilitySourcePreflight({
      provider,
      model,
      source: cap.source,
      recommendedNumCtx: cap.recommendedNumCtx,
    });
    if (violation) {
      const msg = `${violation.message} Build with strict validation to make this an error.`;
      if (strict) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  // Task-contract enforcement (realization-plan P2 / Drift S7). Reuses the
  // capability resolved above — no second resolution. Merges into the same
  // errors[]/warnings[] arrays so build()'s existing strict-throw enforces it.
  if (taskContract) {
    validateTaskContract(
      taskContract.contract,
      taskContract.exposedToolNames,
      resolvedCapability,
      taskContract.hasMcpServers ?? false,
      strict,
      warnings,
      errors,
    );
  }

  return { warnings, errors, resolvedModel };
}

/**
 * Pre-flight connection check for local providers (e.g. Ollama).
 * Verifies the service is reachable before building the agent.
 */
export async function validateProviderConnection(
  provider: ProviderName,
  ollamaEndpoint?: string,
  ollamaApiKey?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (provider === "ollama") {
    // Same endpoint + key resolution the provider and the capability probe use
    // (Ollama Cloud rejects unauthenticated requests). The message never
    // contains the key.
    const check = await checkOllamaConnection({ baseUrl: ollamaEndpoint, apiKey: ollamaApiKey });
    return check.ok ? { ok: true } : { ok: false, error: check.message };
  }
  return { ok: true };
}

/** When {@link logBuildInfo} prints: the run's verbosity and the stdout it lands on. */
export interface BuildInfoDisplay {
  /** Verbosity set with `withObservability({ verbosity })`; `undefined` when none was set. */
  readonly verbosity?: VerbosityLevel;
  /** Host fact; tests inject it. Default: `process.stdout.isTTY`. */
  readonly stdoutIsTTY?: () => boolean;
}

/**
 * Print the `✓ Provider | Model | API key` line after a successful build.
 *
 * Narration, so it follows the same verbosity rule as phase lines
 * (`resolveVerbosity`): it prints only when the resolved verbosity is not
 * "minimal". Unset verbosity piped (`| cat`, CI, a server) resolves to
 * "minimal", so stdout carries the answer alone. The key itself never prints.
 *
 * @param provider - Provider name.
 * @param resolvedModel - Model the build resolved.
 * @param providerApiKeyOverride - Key passed via `.withProvider` config.
 * @param display - Verbosity and TTY facts; see {@link BuildInfoDisplay}.
 */
export function logBuildInfo(
  provider: ProviderName,
  resolvedModel: string,
  providerApiKeyOverride?: string,
  display: BuildInfoDisplay = {},
): void {
  const isTTY = (display.stdoutIsTTY ?? stdoutIsTTY)();
  if (resolveVerbosity(display.verbosity, isTTY) === "minimal") return;
  const key = readProviderApiKey(provider) ?? providerApiKeyOverride;
  const keyDisplay =
    key
      ? providerApiKeyOverride
        ? "(set via .withProvider config)"
        : "(set)"
      : NO_KEY_PROVIDERS.has(provider)
        ? "(not required)"
        : "(missing)";

  console.log(`✓ Provider: ${provider} | Model: ${resolvedModel} | API key: ${keyDisplay}`);
}
