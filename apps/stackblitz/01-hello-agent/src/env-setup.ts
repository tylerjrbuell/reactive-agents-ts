/**
 * Shared playground setup: provider detection + run reporting.
 *
 * Each StackBlitz demo is a standalone npm project, so this file is
 * copied into every demo rather than shared via a workspace dependency.
 * The copies stay byte-identical (pinned by tests/stackblitz-defaults.test.ts).
 */

import { existsSync, readFileSync } from "node:fs";

/**
 * Load `.env` (created from .env.example by `npm start`'s prestart step)
 * into process.env. Done in code rather than with Node's
 * `--env-file-if-exists` flag, which needs Node 22.9+. Variables already
 * set in the environment win over the file.
 */
function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    const [, name, raw] = match;
    const value = raw.replace(/^(["'])(.*)\1$/, "$2");
    if (process.env[name] === undefined) process.env[name] = value;
  }
}
loadDotEnv();

export type ProviderName =
  | "test"
  | "gemini"
  | "anthropic"
  | "openai"
  | "groq"
  | "xai"
  | "litellm"
  | "ollama";

/**
 * Which env var makes each provider usable. The framework supports more
 * providers than these (the full list is in the docs' LLM Providers page);
 * the demos detect the ones people actually bring to a playground.
 */
const PROVIDER_KEYS: ReadonlyArray<readonly [ProviderName, string]> = [
  ["gemini", "GOOGLE_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["xai", "XAI_API_KEY"],
  ["litellm", "LITELLM_BASE_URL"], // OpenAI-compatible proxy endpoint
];

const KNOWN_PROVIDERS: readonly string[] = [
  "test",
  "gemini",
  "anthropic",
  "openai",
  "groq",
  "xai",
  "litellm",
  "ollama",
];

/** Treat empty or unedited placeholder values as "no key". */
export const realKey = (value?: string): boolean =>
  !!value &&
  value.trim().length > 0 &&
  !/^your_|_here$|^<.*>$/i.test(value.trim());

/** First provider (recommended order) that has a usable key or endpoint. */
export function detectProvider(): ProviderName | undefined {
  for (const [name, varName] of PROVIDER_KEYS) {
    if (realKey(process.env[varName])) return name;
  }
  return undefined;
}

/** Explicit PROVIDER wins, then key detection, then the demo fallback. */
export function resolveProvider(fallback: ProviderName): ProviderName {
  const explicit = process.env.PROVIDER?.trim().toLowerCase();
  if (explicit && KNOWN_PROVIDERS.includes(explicit)) {
    return explicit as ProviderName;
  }
  return detectProvider() ?? fallback;
}

/** True when the selected provider can actually run. */
export function hasKeyFor(provider: ProviderName): boolean {
  if (provider === "test") return true; // keyless: scripted answers, no model call
  if (provider === "ollama") return true; // local tunnel: no key needed
  const varName = PROVIDER_KEYS.find(([name]) => name === provider)?.[1];
  return varName !== undefined && realKey(process.env[varName]);
}

/** The one place to put a key: `.env` (created from .env.example on first start). */
const KEY_STEPS = `  Open .env in the file tree, paste ONE key after the =, e.g.
    GOOGLE_API_KEY=...   (free tier at ai.google.dev)
  then restart the terminal (the circular-arrow icon).
  .env.example lists every supported key.`;

/**
 * Printed before a keyless run: no key was found, so the demo runs the
 * framework's built-in `test` provider with scripted answers.
 */
export function printKeylessNotice(): void {
  console.log(`
================================================
  KEYLESS MODE: no API key found, so this run uses the
  built-in \`test\` provider. Its answers are SCRIPTED (no
  model is called); the agent, its tool calls, the stream
  and the receipt are real.

  To run a real model:
${KEY_STEPS}
================================================`);
}

/** Shown when PROVIDER names a provider whose key is missing. */
export function printSetupGuide(): void {
  console.log(`
================================================
  PROVIDER=${process.env.PROVIDER ?? ""} is set, but its key is missing.
${KEY_STEPS}

  GOOGLE_API_KEY     -> ai.google.dev         (free tier, recommended)
  ANTHROPIC_API_KEY  -> console.anthropic.com
  OPENAI_API_KEY     -> platform.openai.com
  GROQ_API_KEY       -> console.groq.com      (fast hosted Llama, free tier)
  XAI_API_KEY        -> console.x.ai
  LITELLM_BASE_URL   -> any OpenAI-compatible endpoint (40+ models)

  Or remove the PROVIDER line: the demo then detects the key
  you set, or runs keyless.

  Local Ollama (Chrome) needs an HTTPS tunnel - WebContainer
  localhost is NOT your machine. On your host run:
    OLLAMA_ORIGINS=* ollama serve
    cloudflared tunnel --url http://localhost:11434
  then set:
    PROVIDER=ollama
    OLLAMA_ENDPOINT=https://YOUR-TUNNEL.trycloudflare.com
================================================
`);
}

export interface RunRow {
  readonly label: string;
  readonly ok: boolean;
  readonly detail?: string;
}

/**
 * Collects per-run outcomes and prints one summary at the end so a
 * failed run is explained instead of silently printing empty output.
 */
export function createFinisher(): {
  add: (row: RunRow) => void;
  report: () => void;
} {
  const rows: RunRow[] = [];
  return {
    add: (row) => {
      rows.push(row);
    },
    report: () => {
      console.log("\n===============================================");
      console.log("                  RUN SUMMARY                  ");
      console.log("===============================================");
      for (const row of rows) {
        const mark = row.ok ? "[ok]   " : "[fail] ";
        console.log(`${mark}${row.label}${row.detail ? ` - ${row.detail}` : ""}`);
      }
      const failures = rows.filter((row) => !row.ok).length;
      if (failures > 0) {
        console.log(
          "\nSome runs failed. Common causes: provider rate limit, a model" +
            " without tool-calling support, or a stale MODEL override.\n" +
            "Try: unset MODEL (use the provider default), simplify the task," +
            " or set PROVIDER= to a different key."
        );
      } else {
        console.log("\nAll runs completed. Open src/agent.ts to see how it works" +
          " - every line maps to a documented framework feature.");
      }
    },
  };
}
