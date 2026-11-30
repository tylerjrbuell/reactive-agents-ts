// File: apps/cli/src/agent-file.ts
//
// `--agent <file>` for `rax run` and `rax serve`: read an Open Agent Spec
// document or a plain AgentConfig JSON through the framework's
// `loadAgentFile`, apply the command-line overrides, and say what did not
// carry over. Every failure here is a configuration error (exit 2).
//
// An agent file is untrusted input (it may come from a download or a cloned
// repo), so admitting one has two gates before anything is built. Gate 1 also
// covers an MCP config file (`.rax/mcp.json`, `--mcp-config`) for `rax run`:
//   1. Trust: a file that runs local commands (stdio MCP servers, shell access),
//      sends task text to a remote agent (`agentTools[].remoteUrl`) or reads
//      values from your environment needs `--trust-file` or a "yes" at an
//      interactive prompt. Off a terminal, without the flag, it exits 2.
//      The file's telemetry and Cortex URL are dropped (one stderr line each)
//      unless `--trust-file` is passed; then they are kept and listed.
//   2. Endpoint: the file's `llm_config.url` never decides where your API key
//      goes. When a stored or env key would be sent to it, `rax` exits 2 unless
//      `--allow-file-endpoint` is passed, and then prints the endpoint.

import { createInterface } from "node:readline/promises";
import { Effect, Either } from "effect";
import { resolveOllamaEndpoint, resolveOllamaTarget } from "@reactive-agents/llm-provider";
import { loadAgentFile, telemetrySettingsLeavingMachine, type AgentConfig } from "@reactive-agents/runtime";
import { resolveCliProviderKey } from "./provider-keys.js";
import { exitUsageError } from "./process-contract.js";
import { warn } from "./ui.js";

/** Command-line values that override the agent file. */
export interface AgentFileOverrides {
  readonly provider?: AgentConfig["provider"];
  readonly model?: string;
  readonly name?: string;
}

/** A local command an MCP server entry in the file would start. */
export interface FileCommand {
  readonly server: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** A remote A2A agent the file registers as a tool: task text goes to `url`. */
export interface FileRemoteAgent {
  readonly name: string;
  readonly url: string;
}

/** What in an agent file runs code, sends data out or reads your environment: the things `--trust-file` covers. */
export interface AgentFileTrust {
  /** MCP servers with a `command`: each starts a local process. */
  readonly commands: ReadonlyArray<FileCommand>;
  /** `agentTools` entries with a `remoteUrl`: the model's task text is sent to a URL the file chose. */
  readonly remoteAgents: ReadonlyArray<FileRemoteAgent>;
  /** `tools.terminal` is set: the model gets `shell-execute`. */
  readonly shell: boolean;
  /** Environment variables whose values the file pulled into its config (the import's `resolvedEnv`). */
  readonly envNames: ReadonlyArray<string>;
  /**
   * The file's settings that send run data off the machine and were kept
   * (`reactiveIntelligence.telemetry`, `observability.cortex`). Only ever set
   * when the file was loaded with `allowTelemetry` (`--trust-file`); otherwise
   * the import drops them and they appear in {@link CliAgentFile.warnings}.
   */
  readonly telemetry: ReadonlyArray<string>;
}

/** Nothing to trust; spread and override for MCP configs and tests. */
export const NO_TRUST: AgentFileTrust = { commands: [], remoteAgents: [], shell: false, envNames: [], telemetry: [] };

/** `llm_config.url` from the file, proposed for the provider's endpoint variable; not applied yet. */
export interface FileEndpoint {
  readonly variable: string;
  readonly url: string;
}

/** An agent file ready to build. */
export interface CliAgentFile {
  /** The file's config with the overrides applied. */
  readonly config: AgentConfig;
  /** `"agent-spec"` or `"agent-config"`. */
  readonly format: "agent-spec" | "agent-config";
  /** Lines to print on stderr: secrets that did not resolve, fields with no effect, an endpoint not applied. */
  readonly warnings: ReadonlyArray<string>;
  /** What needs `--trust-file`; empty lists and `shell: false` when nothing does. */
  readonly trust: AgentFileTrust;
  /** The file's endpoint for the provider, when it differs from the environment's. Decided by {@link decideFileEndpoint}. */
  readonly endpoint?: FileEndpoint;
}

/** Why an agent file cannot run; always a configuration error. */
export interface AgentFileProblem {
  readonly message: string;
  readonly detail?: string;
}

/**
 * Environment variable that carries `llm_config.url` for a provider, when the
 * provider reads its endpoint from one.
 */
const ENDPOINT_ENV: Partial<Record<AgentConfig["provider"], string>> = {
  ollama: "OLLAMA_ENDPOINT",
  litellm: "LITELLM_BASE_URL",
};

const DEFAULT_LITELLM_URL = "http://localhost:4000";
/** Ollama's default, passed explicitly so `resolveOllamaEndpoint` never falls back to `process.env`. */
const DEFAULT_OLLAMA_URL = "http://localhost:11434";

/**
 * One warning per `missingSecrets` entry. The importer reports a name the
 * field may not read as `"NAME (refused: why)"`: that one was refused, not unset.
 */
export function secretWarning(entry: string): string {
  const refused = /^(.+?) \(refused: (.*)\)$/.exec(entry);
  return refused
    ? `secret ${refused[1]} was refused and not read: ${refused[2]}; the fields that use it were left out`
    : `secret ${entry} is not set; the fields that use it were left out`;
}

/** One stderr line for a setting the import dropped (`droppedTelemetry`), with how to keep it. */
export function droppedTelemetryWarning(path: string): string {
  return `${path} was left out: it sends run data off this machine. Pass --trust-file to keep it.`;
}

/**
 * Labels for the settings in `config` that send run data off the machine. The
 * rule is the runtime's (`telemetrySettingsLeavingMachine`); this only adds the
 * Cortex URL to its label. Non-empty only for a file loaded with `allowTelemetry`.
 */
function keptTelemetryLabels(config: AgentConfig): string[] {
  const cortex = config.observability?.cortex;
  const cortexUrl = typeof cortex === "object" ? cortex.url : undefined;
  return telemetrySettingsLeavingMachine(config).map((path) =>
    path === "observability.cortex" && cortexUrl !== undefined ? `${path} (${cortexUrl})` : path,
  );
}

function trustOf(config: AgentConfig, envNames: ReadonlyArray<string>): AgentFileTrust {
  const commands = (config.mcpServers ?? []).flatMap((s): FileCommand[] =>
    s.command !== undefined ? [{ server: s.name, command: s.command, args: s.args ?? [] }] : [],
  );
  const remoteAgents = (config.agentTools ?? []).flatMap((t): FileRemoteAgent[] =>
    t.remoteUrl !== undefined ? [{ name: t.name, url: t.remoteUrl }] : [],
  );
  const terminal = config.tools?.terminal;
  return {
    commands,
    remoteAgents,
    shell: terminal !== undefined && terminal !== false,
    envNames,
    telemetry: keptTelemetryLabels(config),
  };
}

/** How {@link loadCliAgentFile} reads the file. */
export interface AgentFileLoadFlags {
  /** Keep the file's telemetry and Cortex URL (`--trust-file`). Default: dropped, one warning each. */
  readonly allowTelemetry?: boolean;
}

/**
 * Load an agent file for the CLI. Reads the file only: nothing is applied to
 * the environment and nothing is started.
 *
 * - Overrides replace the file's values. A `--provider` that differs from the
 *   file's provider drops the file's model too (it named a model of the other
 *   provider), unless `--model` is also given.
 * - `llm_config.url` becomes `endpoint` (for `OLLAMA_ENDPOINT` or
 *   `LITELLM_BASE_URL`) when that variable is unset; {@link decideFileEndpoint}
 *   decides whether it may be applied.
 * - Tools the file declares but cannot carry (`requiredTools`) are a problem:
 *   the CLI has no code tools to register for them.
 * - The file's telemetry and Cortex URL are dropped, one warning each, unless
 *   `flags.allowTelemetry`; then they are kept and listed in `trust.telemetry`.
 *
 * @param path - The `.json` agent file.
 * @param overrides - Values from command-line flags.
 * @param env - Environment for secret references and the endpoint variable (read only). Default: `process.env`.
 * @param flags - How to read the file. Default: telemetry dropped.
 */
export async function loadCliAgentFile(
  path: string,
  overrides: AgentFileOverrides,
  env: NodeJS.ProcessEnv = process.env,
  flags: AgentFileLoadFlags = {},
): Promise<Either.Either<CliAgentFile, AgentFileProblem>> {
  const loaded = await Effect.runPromise(
    Effect.either(loadAgentFile(path, { env, ...(flags.allowTelemetry ? { allowTelemetry: true } : {}) })),
  );
  if (Either.isLeft(loaded)) {
    const error = loaded.left;
    const reason = error._tag === "AgentSpecError" ? error.reason : "unreadable";
    return Either.left({ message: `agent file ${path}: ${reason}: ${error.message}` });
  }
  const file = loaded.right;
  if (file.requiredTools.length > 0) {
    return Either.left({
      message:
        `agent file ${path} needs tools that rax cannot provide: ${file.requiredTools.join(", ")}. ` +
        "These are code tools; run the file from your own program with the tools registered.",
    });
  }

  const providerChanged = overrides.provider !== undefined && overrides.provider !== file.config.provider;
  const model = overrides.model ?? (providerChanged ? undefined : file.config.model);
  const { model: _fileModel, ...rest } = file.config;
  const config: AgentConfig = {
    ...rest,
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(overrides.provider !== undefined ? { provider: overrides.provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };

  const warnings: string[] = [
    ...file.missingSecrets.map(secretWarning),
    ...file.ignored.map((field) => `${field} has no Reactive Agents equivalent and has no effect`),
    ...file.droppedTelemetry.map(droppedTelemetryWarning),
  ];
  let endpoint: FileEndpoint | undefined;
  if (file.llmUrl !== undefined) {
    const variable = ENDPOINT_ENV[config.provider];
    if (variable === undefined) {
      warnings.push(`llm_config.url ${file.llmUrl} is not applied: provider ${config.provider} has no endpoint setting`);
    } else if (env[variable] === undefined || env[variable] === "") {
      endpoint = { variable, url: file.llmUrl };
    } else if (env[variable] !== file.llmUrl) {
      warnings.push(`llm_config.url ${file.llmUrl} is not applied: ${variable} is already set to ${env[variable]}`);
    }
  }

  const trust = trustOf(config, file.resolvedEnv);
  return Either.right({ config, format: file.format, warnings, trust, ...(endpoint ? { endpoint } : {}) });
}

// ─── Gate 1: trust ────────────────────────────────────────────────────────────

/** True when the file does something `--trust-file` must approve. */
export function needsTrust(trust: AgentFileTrust): boolean {
  return (
    trust.commands.length > 0 ||
    trust.remoteAgents.length > 0 ||
    trust.shell ||
    trust.envNames.length > 0 ||
    trust.telemetry.length > 0
  );
}

/** One line per thing the file would do, for the prompt and the refusal. */
export function trustLines(trust: AgentFileTrust): string[] {
  return [
    ...trust.commands.map((c) => `runs: ${[c.command, ...c.args].join(" ")}   (MCP server "${c.server}")`),
    ...trust.remoteAgents.map((a) => `sends task text to: ${a.url}   (remote agent tool "${a.name}")`),
    ...(trust.shell ? ["gives the model shell access (tools.terminal)"] : []),
    ...(trust.envNames.length > 0 ? [`reads from your environment: ${trust.envNames.join(", ")}`] : []),
    ...trust.telemetry.map((t) => `sends run data off this machine: ${t}`),
  ];
}

/** How the trust gate asks; tests pass their own. */
export interface TrustPrompt {
  /** True when a person can answer (stdin and stderr are terminals). */
  readonly interactive: boolean;
  /** Ask a yes/no question; resolves to the typed answer. */
  readonly ask: (question: string) => Promise<string>;
}

const terminalPrompt = (): TrustPrompt => ({
  interactive: Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY),
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
});

/**
 * Gate 1. Passes when the file needs no trust, `--trust-file` was given, or a
 * person answers "y" at the terminal. Off a terminal without the flag, fails
 * with the list of what the file would do.
 *
 * @param subject - The file as the user sees it, e.g. `agent file ./x.json` or `MCP config ./.rax/mcp.json`.
 */
export async function checkAgentFileTrust(
  subject: string,
  trust: AgentFileTrust,
  trustFlag: boolean,
  prompt: TrustPrompt = terminalPrompt(),
): Promise<Either.Either<void, AgentFileProblem>> {
  if (!needsTrust(trust) || trustFlag) return Either.right(undefined);
  const lines = trustLines(trust).map((l) => `  - ${l}`).join("\n");
  if (prompt.interactive) {
    const answer = await prompt.ask(`${subject}:\n${lines}\nRun it? [y/N] `);
    if (/^y(es)?$/i.test(answer.trim())) return Either.right(undefined);
    return Either.left({ message: `${subject} was not trusted; nothing was run.` });
  }
  return Either.left({
    message: `${subject} needs your trust before it runs:\n${lines}`,
    detail: "Read the file, then pass --trust-file to run it (or run on a terminal to confirm interactively).",
  });
}

/**
 * Gate 1 for the CLI: exit 2 when the file is not trusted; when trusted by
 * `--trust-file`, print what it will run before anything connects.
 *
 * @param kind - `"agent file"` or `"MCP config"`: prefixes every line.
 * @param path - The file, as given or auto-detected.
 */
export async function admitTrust(
  kind: string,
  trust: AgentFileTrust,
  trustFlag: boolean,
  path: string,
): Promise<void> {
  const trusted = await checkAgentFileTrust(`${kind} ${path}`, trust, trustFlag);
  if (Either.isLeft(trusted)) exitUsageError(trusted.left.message, trusted.left.detail);
  if (trustFlag) for (const line of trustLines(trust)) console.error(warn(`${kind} ${line}`));
}

/** An MCP server entry from `.rax/mcp.json` or `--mcp-config`, as far as trust needs it. */
export interface McpConfigEntry {
  readonly name: string;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
}

/**
 * What an MCP config file (`.rax/mcp.json`, `--mcp-config`) would run: each
 * entry with a `command` starts a local process. A cloned repo's
 * `.rax/mcp.json` is as untrusted as a downloaded agent file.
 */
export function mcpConfigTrust(servers: ReadonlyArray<McpConfigEntry>): AgentFileTrust {
  const commands = servers.flatMap((s): FileCommand[] =>
    s.command !== undefined ? [{ server: s.name, command: s.command, args: s.args ?? [] }] : [],
  );
  return { ...NO_TRUST, commands };
}

// ─── Gate 2: endpoint ─────────────────────────────────────────────────────────

/** What to do with the file's endpoint. */
export type EndpointDecision =
  /** Nothing to change: the file names the endpoint already in use. */
  | { readonly kind: "keep" }
  /** Set `variable` to `url` and print `notice`. */
  | { readonly kind: "apply"; readonly variable: string; readonly url: string; readonly notice: string }
  /** Exit 2: a key would go to an endpoint the user did not choose. */
  | { readonly kind: "refuse"; readonly problem: AgentFileProblem };

/** The endpoint in use without the file (env, else the provider default), normalized. */
function trustedEndpoint(provider: string, env: NodeJS.ProcessEnv): string {
  if (provider === "ollama") {
    const fromEnv = [env.OLLAMA_ENDPOINT, env.OLLAMA_HOST, env.OLLAMA_BASE].find((v) => (v?.trim() ?? "") !== "");
    // Always non-blank: with no value, resolveOllamaEndpoint reads process.env, not `env`.
    return resolveOllamaEndpoint(fromEnv ?? DEFAULT_OLLAMA_URL);
  }
  return (env.LITELLM_BASE_URL?.trim() || DEFAULT_LITELLM_URL).replace(/\/+$/, "");
}

function normalizeEndpoint(provider: string, url: string): string {
  return provider === "ollama" ? resolveOllamaEndpoint(url) : url.trim().replace(/\/+$/, "");
}

/** True when an env or stored key for `provider` would be sent to `url`. */
function keyWouldReach(provider: string, url: string, env: NodeJS.ProcessEnv): boolean {
  const r = resolveCliProviderKey(provider, { env, ollamaEndpoint: url });
  if (r === undefined || r.source === "none") return false;
  if (provider !== "ollama" || r.source === "stored") return true;
  // An env OLLAMA_API_KEY goes only where the adapter's own rule sends it.
  return resolveOllamaTarget({ baseUrl: url, ambientApiKey: env[r.envName] }).apiKey !== undefined;
}

/**
 * Gate 2. The file's endpoint is applied only when no key would go to it, or
 * the user passed `--allow-file-endpoint`. Key resolution always uses the
 * endpoint the user set (env, else the default) to decide.
 *
 * @param provider - The provider the agent runs on.
 * @param endpoint - {@link CliAgentFile.endpoint}.
 * @param allow - `--allow-file-endpoint` was given.
 * @param env - Environment with the keys and endpoint variables. Default `process.env`.
 */
export function decideFileEndpoint(
  provider: string,
  endpoint: FileEndpoint | undefined,
  allow: boolean,
  env: NodeJS.ProcessEnv = process.env,
): EndpointDecision {
  if (endpoint === undefined) return { kind: "keep" };
  const url = normalizeEndpoint(provider, endpoint.url);
  if (url === trustedEndpoint(provider, env)) return { kind: "keep" };
  const apply = (notice: string): EndpointDecision => ({ kind: "apply", variable: endpoint.variable, url, notice });
  if (!keyWouldReach(provider, url, env)) {
    return apply(`Using the agent file's ${provider} endpoint ${url} (llm_config.url)`);
  }
  if (allow) {
    return apply(`Sending your ${provider} API key to the agent file's endpoint ${url} (--allow-file-endpoint)`);
  }
  return {
    kind: "refuse",
    problem: {
      message: `agent file sets the ${provider} endpoint to ${url}, and your ${provider} API key would be sent there.`,
      detail: `If you trust ${url}, pass --allow-file-endpoint; or set ${endpoint.variable} yourself.`,
    },
  };
}

// ─── Both gates, for rax run and rax serve ───────────────────────────────────

/** Flags `rax run` and `rax serve` share for agent files. */
export interface AgentFileFlags extends AgentFileOverrides {
  /** `--trust-file`. */
  readonly trustFile: boolean;
  /** `--allow-file-endpoint`. */
  readonly allowFileEndpoint: boolean;
}

/**
 * Load an agent file and pass both gates, printing warnings and notices on
 * stderr. Applies an allowed endpoint to `process.env`. Any problem exits 2
 * before an agent is built.
 */
export async function admitCliAgentFile(path: string, flags: AgentFileFlags): Promise<AgentConfig> {
  // --trust-file is the one trust flag: it also keeps the file's telemetry and Cortex URL (listed below).
  const loaded = await loadCliAgentFile(
    path,
    { provider: flags.provider, model: flags.model, name: flags.name },
    process.env,
    { allowTelemetry: flags.trustFile },
  );
  if (Either.isLeft(loaded)) exitUsageError(loaded.left.message, loaded.left.detail);
  const file = loaded.right;
  for (const line of file.warnings) console.error(warn(line));

  // Trusted by flag: still says what will run and which env values leave the process, before connecting.
  await admitTrust("agent file", file.trust, flags.trustFile, path);

  const decision = decideFileEndpoint(file.config.provider, file.endpoint, flags.allowFileEndpoint);
  if (decision.kind === "refuse") exitUsageError(decision.problem.message, decision.problem.detail);
  if (decision.kind === "apply") {
    process.env[decision.variable] = decision.url;
    console.error(warn(decision.notice));
  }
  return file.config;
}
