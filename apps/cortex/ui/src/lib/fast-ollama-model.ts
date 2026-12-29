/**
 * Settings · Providers "Fast Ollama model": what the server's judgment fallback
 * (`server/services/cortex-judgment-layer.ts`) actually requires of it.
 *
 * Answer-for-me asks the Ollama backend's `/api/decision` endpoint, which only the dedicated
 * System-1 decision models serve; a general chat model (for example `qwen3:4b`) answers HTTP 400
 * there. The server honours an explicit value as a deliberate choice (it beats a TypeSafe key),
 * so the UI warns instead of blocking. Keep {@link SYSTEM_ONE_OLLAMA_MODELS} in step with the
 * server's set of the same name.
 */

/** Base names of the dedicated Ollama System-1 decision models. */
export const SYSTEM_ONE_OLLAMA_MODELS: ReadonlySet<string> = new Set(["nimble", "clef", "clef-flash"]);

/** True when `model` (any namespace/tag, e.g. `acme/nimble:latest`) is a System-1 decision model. */
export function isSystemOneOllamaModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  const baseName = (normalized.split("/").pop() ?? normalized).split(":")[0] ?? "";
  return SYSTEM_ONE_OLLAMA_MODELS.has(baseName);
}

/**
 * Warning for a non-blank value the decision endpoint will reject, or `null` when the value is
 * blank (fallback applies) or a System-1 model.
 */
export function fastOllamaModelWarning(model: string): string | null {
  const trimmed = model.trim();
  if (trimmed === "" || isSystemOneOllamaModel(trimmed)) return null;
  return `"${trimmed}" is not a System-1 decision model (nimble, clef, clef-flash). Ollama's decision endpoint rejects general chat models, so Answer-for-me judgment will fail with this value.`;
}

/** Help text for the Settings row; states the server's precedence and fallback exactly. */
export const FAST_OLLAMA_MODEL_HELP =
  "Optional Ollama System-1 decision model (nimble, clef or clef-flash) for Answer-for-me judgment. When set, it is used ahead of a TypeSafe key. When blank, Cortex uses a TypeSafe key if one resolves, then the session's own Ollama model if it is a System-1 model, then the session's provider.";
