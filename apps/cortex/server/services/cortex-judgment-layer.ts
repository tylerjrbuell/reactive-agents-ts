/**
 * The judgment backend an Answer-for-me agent gets when its desk user did not configure one
 * (Lab · Judgment), so the posture works with no paid key.
 *
 * Answer-for-me pauses `destructive` and `unknown` tool calls; the framework's 3-tier decider
 * (`evaluateAnswerForMe`, runtime-construction `postureIsAnswerForMe`) asks the agent's
 * `JudgmentService` first and a person only when it cannot decide. Without `.withJudgment()` the
 * decider finds no service and every paused call goes to the human card. This module picks the
 * best backend that needs no extra setup, in this order:
 *
 * 1. `jev`: a TypeSafe key resolves (Settings · Providers, or `TYPESAFE_API_KEY`).
 * 2. `ollama`: the Settings fast model, else the session's own Ollama model, on the Ollama endpoint.
 * 3. `llm`: the session's provider, when it is not Ollama (the model that already runs the agent).
 * 4. none: no judgment is wired; every paused call falls through to the human approval card.
 *
 * The Tier-2 red-line floor (`git push --force`, `npm publish`, secret paths) runs before the
 * backend inside the framework decider, so no backend choice here can approve a red line.
 *
 * {@link resolveJudgmentFallback} is pure; {@link judgmentFallbackInputs} reads the key store, the
 * environment and the Ollama endpoint, and `cortexAgentBuilder` applies the result.
 */
import { Effect } from "effect";
import type { JudgmentBuilderOptions } from "@reactive-agents/runtime";
import type { CortexDb } from "../db/toolset-queries.js";
import { typesafeEnvKeySet } from "../env-config.js";
import { effectiveOllamaEndpoint } from "./ollama-cloud.js";
import { getPreferences } from "./preferences.js";
import { providerKeyForAgent } from "./provider-key-store.js";
import { TYPESAFE_KEY_ID } from "./cortex-judgment.js";

/** Which backend the fallback chose; `none` means no judgment (the human card decides). */
export type JudgmentFallbackSource = "jev" | "ollama" | "llm" | "none";

/** The active session's model setup, as the build funnel sees it. */
export interface JudgmentSessionInputs {
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  /** The Ollama server root the session (and the Ollama backend) talks to. */
  readonly ollamaEndpoint?: string | undefined;
}

/** Everything the choice depends on, explicit so the function stays pure. */
export interface JudgmentFallbackInputs {
  /** The agent's resolved tool posture (`toolPolicy.tools.posture`). */
  readonly posture: string | undefined;
  /** The saved TypeSafe key when it wins over the env key (`providerKeyForAgent`). */
  readonly typesafeKey?: string;
  /** True when `TYPESAFE_API_KEY` is set in the server environment. */
  readonly typesafeEnvKey: boolean;
  /** Settings' fast/decision Ollama model, when one is configured. */
  readonly fastOllamaModel?: string;
  readonly session: JudgmentSessionInputs;
}

/** The chosen backend and the `.withJudgment()` options for it (absent when `none`). */
export interface ResolvedJudgmentFallback {
  readonly source: JudgmentFallbackSource;
  readonly options?: JudgmentBuilderOptions;
}

const NONE: ResolvedJudgmentFallback = { source: "none" };

const text = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== "" ? v.trim() : undefined);

/** Dedicated Ollama System-1 decision models that support `/api/decision`. */
const SYSTEM_ONE_OLLAMA_MODELS: ReadonlySet<string> = new Set(["nimble", "clef", "clef-flash"]);

function isSystemOneOllamaModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  const baseName = (normalized.split("/").pop() ?? normalized).split(":")[0] ?? "";
  return SYSTEM_ONE_OLLAMA_MODELS.has(baseName);
}

/**
 * Pick the judgment backend for an agent. Only Answer-for-me gets one; every other posture
 * is `none` (judgment stays off unless the desk user enabled it in Lab · Judgment).
 */
export function resolveJudgmentFallback(inputs: JudgmentFallbackInputs): ResolvedJudgmentFallback {
  if (inputs.posture !== "answer-for-me") return NONE;

  const baseUrl = text(inputs.session.ollamaEndpoint);
  const ollama = (model: string): ResolvedJudgmentFallback => ({
    source: "ollama",
    options: { backend: "ollama", model, ...(baseUrl !== undefined ? { baseUrl } : {}) },
  });

  // An explicitly configured fast model is a deliberate choice and beats any key.
  const explicitModel = text(inputs.fastOllamaModel);
  if (explicitModel !== undefined) return ollama(explicitModel);

  const apiKey = text(inputs.typesafeKey);
  if (apiKey !== undefined || inputs.typesafeEnvKey) {
    return { source: "jev", options: { backend: "jev", ...(apiKey !== undefined ? { apiKey } : {}) } };
  }

  const sessionModel = inputs.session.provider === "ollama" ? text(inputs.session.model) : undefined;
  if (sessionModel !== undefined) {
    // Only dedicated System-1 models (e.g. nimble, clef) accept Ollama's /api/decision endpoint;
    // general chat models like qwen3:4b return HTTP 400 there, so fall back to the LLM backend.
    return isSystemOneOllamaModel(sessionModel)
      ? ollama(sessionModel)
      : { source: "llm", options: { backend: "llm" } };
  }

  const provider = text(inputs.session.provider);
  if (provider !== undefined && provider !== "ollama") return { source: "llm", options: { backend: "llm" } };

  return NONE;
}

/** Read the saved Settings `fastOllamaModel` preference (trimmed), or `undefined` when blank. */
export function settingsFastOllamaModel(db: CortexDb): string | undefined {
  const raw = Effect.runSync(getPreferences(db)).fastOllamaModel.trim();
  return raw === "" ? undefined : raw;
}

/**
 * Read the live inputs for {@link resolveJudgmentFallback}: the saved TypeSafe key, the
 * environment, the effective Ollama endpoint, and the Settings `fastOllamaModel` when passed.
 */
export function judgmentFallbackInputs(
  posture: string | undefined,
  session: Omit<JudgmentSessionInputs, "ollamaEndpoint">,
  fastOllamaModel?: string,
): JudgmentFallbackInputs {
  const typesafeKey = providerKeyForAgent(TYPESAFE_KEY_ID);
  return {
    posture,
    ...(typesafeKey !== undefined ? { typesafeKey } : {}),
    typesafeEnvKey: typesafeEnvKeySet(),
    ...(fastOllamaModel !== undefined ? { fastOllamaModel } : {}),
    session: { ...session, ollamaEndpoint: effectiveOllamaEndpoint() },
  };
}
