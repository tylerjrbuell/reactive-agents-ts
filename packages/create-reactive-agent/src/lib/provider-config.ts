import type { Provider } from "../types.js";

/**
 * The stub value written into `.env.example` / `.dev.vars`. The generated key
 * guard treats it as unset: a `.env` copied without editing would otherwise
 * pass the guard and die on a provider 401 with a stack trace.
 */
export const KEY_PLACEHOLDER = "your-key-here";

/**
 * Every provider a template can be scaffolded for, in prompt order. The one
 * list: the `create-reactive-agent` CLI and `rax init` both validate
 * `--provider` against it.
 */
const PROVIDERS: readonly Provider[] = ["anthropic", "openai", "google", "groq", "xai", "ollama"];

/** The providers a project can be scaffolded for. */
export function listProviders(): readonly Provider[] {
  return PROVIDERS;
}

/** Narrow a user-supplied string to a scaffoldable {@link Provider}. */
export function isProvider(value: string): value is Provider {
  return (PROVIDERS as readonly string[]).includes(value);
}

export function providerEnvVar(p: Provider): string | null {
  switch (p) {
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "openai":
      return "OPENAI_API_KEY";
    case "google":
      return "GOOGLE_API_KEY";
    case "groq":
      return "GROQ_API_KEY";
    case "xai":
      return "XAI_API_KEY";
    case "ollama":
      return null;
  }
}

/**
 * The model a scaffolded project pins in `.withModel(...)`.
 *
 * This package has no runtime dependencies (it must install fast via
 * `npm create`), so it cannot import `PROVIDER_DEFAULT_MODELS` from
 * `@reactive-agents/llm-provider`. Some picks differ from that table on
 * purpose (a cheaper OpenAI model, the Ollama model the quickstart pulls).
 * Every cloud pick must be on the provider's price list (the PriceBook):
 * an unpriced model makes every scaffolded run report its cost as unknown.
 */
export function providerDefaultModel(p: Provider): string {
  switch (p) {
    case "anthropic":
      return "claude-sonnet-4-6";
    case "openai":
      return "gpt-4o-mini";
    case "google":
      return "gemini-2.5-flash";
    case "groq":
      return "openai/gpt-oss-120b";
    case "xai":
      return "grok-4.7";
    case "ollama":
      // Same model the docs quickstart pulls (`ollama pull qwen3:4b`): a
      // ~2.5 GB first download, and the README / next steps name it.
      return "qwen3:4b";
  }
}

export function providerImport(p: Provider): Provider {
  return p;
}

/**
 * The provider name emitted into generated code (`.withProvider("...")`).
 *
 * The CLI accepts `--provider=google` as a friendly alias, but the framework's
 * registered `ProviderName` is `"gemini"` — emitting `"google"` would fail
 * build-validation at runtime. Env var naming (GOOGLE_API_KEY) is unaffected.
 */
export function providerRuntimeName(p: Provider): string {
  return p === "google" ? "gemini" : p;
}

export function providerDisplayName(p: Provider): string {
  switch (p) {
    case "anthropic":
      return "Anthropic (Claude)";
    case "openai":
      return "OpenAI";
    case "google":
      return "Google (Gemini)";
    case "groq":
      return "Groq (fast LPU inference)";
    case "xai":
      return "xAI (Grok)";
    case "ollama":
      return "Ollama (local)";
  }
}
