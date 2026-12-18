import { strategyConflictLineOf } from "@reactive-agents/ui-core";

/** The plain line for a run the Ollama server refused for its credential. */
export const OLLAMA_AUTH_LINE = "Ollama Cloud key missing or invalid. Add or replace it in Settings · Providers.";

/**
 * True when a run's error reads as an Ollama authentication failure (the provider names itself
 * and the cause is a 401 / unauthorized), so the screen can say what to fix and link Settings.
 */
export function isOllamaAuthError(raw: unknown): boolean {
  return typeof raw === "string" && /ollama/i.test(raw) && /\b401\b|unauthori[sz]ed|invalid api key/i.test(raw);
}

/** Display cap for a run's error line (characters). */
const MAX_CHARS = 280;

/** Credential-shaped substrings that must never reach the screen. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /([?&](?:api[_-]?key|key|token|access_token)=)[^&\s]+/gi,
];

/**
 * `text` with credential-shaped tokens redacted (API keys, bearer / basic
 * credentials, `?key=` / `?token=` query values). For any text shown on screen
 * that may carry a secret: error lines, tool call arguments.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    // A captured group is the label to keep (`Bearer`, `?key=`); without one the whole match goes.
    out = out.replace(re, (_match, label: unknown) =>
      typeof label !== "string" ? "[redacted]" : label.endsWith("=") ? `${label}[redacted]` : `${label} [redacted]`,
    );
  }
  return out;
}

/**
 * One display line for a failed run's error (`AgentCompleted.error`, a chat turn's
 * outcome): the first non-blank line, credential-shaped tokens redacted, capped.
 * `undefined` for anything that is not a non-blank string.
 */
export function runErrorLine(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const first = raw.split("\n").find((l) => l.trim() !== "")?.trim();
  if (!first) return undefined;
  if (isOllamaAuthError(first)) return OLLAMA_AUTH_LINE;
  // The framework's refusal of code-action behind an approval gate reads like the up-front note does.
  const conflictLine = strategyConflictLineOf(first);
  if (conflictLine) return conflictLine;
  const line = redactSecrets(first);
  return line.length > MAX_CHARS ? `${line.slice(0, MAX_CHARS - 1)}…` : line;
}

/** Actionable recovery hint paired with a failed run's error line. */
export interface RunErrorHint {
  readonly kind: "ollama-auth" | "ollama-tool-json" | "ollama-unreachable" | "ollama-model-missing";
  readonly message: string;
  readonly link?: { readonly label: string; readonly href: string };
}

const SETTINGS_PROVIDERS_LINK = { label: "Open Settings · Providers", href: "/settings#providers" } as const;

/**
 * Derive an actionable recovery hint for common Ollama failure modes (auth, malformed tool-call
 * argument JSON, unreachable local daemon, or missing pulled model). Returns `undefined` for
 * unrelated errors so generic failures stay uncluttered.
 */
export function runErrorHint(raw: unknown): RunErrorHint | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  if (isOllamaAuthError(raw)) {
    return { kind: "ollama-auth", message: OLLAMA_AUTH_LINE, link: SETTINGS_PROVIDERS_LINK };
  }
  const mentionsOllama = /ollama/i.test(raw) || /:11434\b/.test(raw);
  if (!mentionsOllama) return undefined;

  if (
    /(?:error parsing tool call|tool[_ -]?call.*(?:json|parse|invalid character|unmarshal)|(?:invalid character|unexpected token|malformed).*(?:tool|json|argument))/i.test(
      raw,
    )
  ) {
    return {
      kind: "ollama-tool-json",
      message:
        "The local model emitted malformed JSON for a tool call. Retry the turn, lower temperature, or switch to a model with stronger tool-calling support.",
    };
  }

  if (/(?:model\s+['"`]?[^\s'"`]+['"`]?\s+not found|try pulling it first|pull model|no such model)/i.test(raw)) {
    const match = /model\s+['"`]([^'"`\s]+)['"`]\s+not found/i.exec(raw) ?? /model\s+([^\s'",;]+)\s+not found/i.exec(raw);
    const model = match?.[1];
    return {
      kind: "ollama-model-missing",
      message: model
        ? `Model "${model}" is not installed locally. Run \`ollama pull ${model}\` or pick another model.`
        : "The selected Ollama model is not installed locally. Pull it with `ollama pull <model>` or pick another model.",
      link: SETTINGS_PROVIDERS_LINK,
    };
  }

  if (
    /(?:econnrefused|connection refused|failed to connect|unable to connect|fetch failed|unreachable|enotfound|etimedout|socket hang up|cannot connect)/i.test(
      raw,
    )
  ) {
    return {
      kind: "ollama-unreachable",
      message: "Could not reach the Ollama server. Start Ollama (`ollama serve`) or verify the endpoint in Settings · Providers.",
      link: SETTINGS_PROVIDERS_LINK,
    };
  }

  return undefined;
}
