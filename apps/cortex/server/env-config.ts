/**
 * The server entry's environment, read in one place. `server/index.ts` takes every `CORTEX_*`
 * setting it needs from {@link cortexEnv} instead of touching `process.env`, so the variables are
 * documented here (and in `apps/cortex/AGENTS.md`), testable with an injected env, and counted by
 * `scripts/check-cortex-compliance.sh`. Other modules that read the environment are baselined in
 * that gate and move here as they are touched.
 */

import type { CortexMcpScope } from "./types.js";

/** The resolved entry-point settings. */
export interface CortexEnv {
  /** `CORTEX_URL`, trimmed; undefined when unset or blank. */
  readonly url: string | undefined;
  /** `CORTEX_TOKEN`, trimmed; undefined when unset or blank. */
  readonly token: string | undefined;
  /** `CORTEX_SPAWNED_BY_RAX=1`: the `rax cortex` CLI started the server and prints its own banner. */
  readonly spawnedByRax: boolean;
  /** `CORTEX_STATIC_PATH`, trimmed; undefined when unset or blank. */
  readonly staticPath: string | undefined;
  /** `CORTEX_PORT` (default 4321). */
  readonly port: number;
  /** False when `CORTEX_NO_OPEN=1`. */
  readonly openBrowser: boolean;
  /** `CORTEX_MCP_ENABLED=true|1`: opt-in external MCP server facade (`POST /mcp`), default `false`. */
  readonly mcpEnabled: boolean;
  /** `CORTEX_MCP_SCOPES`: comma-separated scopes (`read`, `write`), default `["read"]`. */
  readonly mcpScopes: readonly CortexMcpScope[];
  /** False only when `CORTEX_ONE_LOG_READS=0` (rollback to legacy chat reads). */
  readonly oneLogReads: boolean;
  /** The environment itself, for resolvers that take an `env` argument (`resolveCortexHostname`, `guardConfigFromEnv`). */
  readonly raw: Readonly<Record<string, string | undefined>>;
}

const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

/**
 * Parse a comma-separated list of external MCP scopes (`read`, `write`).
 * Defaults to `["read"]` when unset or empty; granting `"write"` always retains `"read"`.
 */
export function parseCortexMcpScopes(raw: string | undefined): readonly CortexMcpScope[] {
  if (raw === undefined || raw.trim() === "") return ["read"];
  let hasWrite = false;
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (token === "write") hasWrite = true;
  }
  return hasWrite ? ["read", "write"] : ["read"];
}

/** Read the entry-point settings from `env` (default `process.env`, read on every call). */
export function cortexEnv(env: Readonly<Record<string, string | undefined>> = process.env): CortexEnv {
  const mcpRaw = env.CORTEX_MCP_ENABLED?.trim().toLowerCase();
  return {
    url: trimmed(env.CORTEX_URL),
    token: trimmed(env.CORTEX_TOKEN),
    spawnedByRax: env.CORTEX_SPAWNED_BY_RAX === "1",
    staticPath: trimmed(env.CORTEX_STATIC_PATH),
    port: parseInt(env.CORTEX_PORT ?? "4321", 10),
    openBrowser: env.CORTEX_NO_OPEN !== "1",
    mcpEnabled: mcpRaw === "true" || mcpRaw === "1",
    mcpScopes: parseCortexMcpScopes(env.CORTEX_MCP_SCOPES),
    oneLogReads: env.CORTEX_ONE_LOG_READS !== "0",
    raw: env,
  };
}

/**
 * True when `TYPESAFE_API_KEY` (the Jev judgment backend's key, read by the framework itself) is
 * set and not blank. The Answer-for-me judgment fallback uses it to choose Jev (`cortex-judgment-layer.ts`).
 */
export function typesafeEnvKeySet(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return trimmed(env.TYPESAFE_API_KEY) !== undefined;
}

/**
 * The live, writable `process.env`, for the startup steps that set a process-wide default the
 * framework itself reads (see {@link applyCortexProcessDefaults} and `isolateRunLedger`).
 * Everything else reads settings through {@link cortexEnv}.
 */
export function writableProcessEnv(): Record<string, string | undefined> {
  return process.env;
}

/**
 * Process-wide defaults Cortex sets once at startup (`env` is `process.env` in production).
 *
 * `REACTIVE_AGENTS_NO_AUTO_SHADOW=1`: without it the framework's `build()` probes the local
 * Ollama and, when it answers, wires an observation-only judgment backend even though the
 * agent's Judgment section is unchecked. Every shadow site then POSTs `/v1/systemone` to the
 * same Ollama the chat turn uses (thousands of calls in one session, a third failing with
 * model-load timeouts). Checking Judgment in the Lab calls `.withJudgment()`, which always wins
 * over this opt-out. A value the user already set is left alone.
 */
export function applyCortexProcessDefaults(env: Record<string, string | undefined> = process.env): void {
  if (env.REACTIVE_AGENTS_NO_AUTO_SHADOW === undefined) env.REACTIVE_AGENTS_NO_AUTO_SHADOW = "1";
}
