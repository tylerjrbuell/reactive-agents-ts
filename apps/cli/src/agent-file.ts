// File: apps/cli/src/agent-file.ts
//
// `--agent <file>` for `rax run` and `rax serve`: read an Open Agent Spec
// document or a plain AgentConfig JSON through the framework's
// `loadAgentFile`, apply the command-line overrides, and say what did not
// carry over. Every failure here is a configuration error (exit 2).

import { Effect, Either } from "effect";
import { loadAgentFile, type AgentConfig } from "@reactive-agents/runtime";

/** Command-line values that override the agent file. */
export interface AgentFileOverrides {
  readonly provider?: AgentConfig["provider"];
  readonly model?: string;
  readonly name?: string;
}

/** An agent file ready to build. */
export interface CliAgentFile {
  /** The file's config with the overrides applied. */
  readonly config: AgentConfig;
  /** `"agent-spec"` or `"agent-config"`. */
  readonly format: "agent-spec" | "agent-config";
  /** Lines to print on stderr: secrets that did not resolve, fields with no effect, an endpoint not applied. */
  readonly warnings: ReadonlyArray<string>;
}

/** Why an agent file cannot run; always a configuration error. */
export interface AgentFileProblem {
  readonly message: string;
}

/**
 * Environment variable that carries `llm_config.url` for a provider, when the
 * provider reads its endpoint from one.
 */
const ENDPOINT_ENV: Partial<Record<AgentConfig["provider"], string>> = {
  ollama: "OLLAMA_ENDPOINT",
  litellm: "LITELLM_BASE_URL",
};

/**
 * Load an agent file for the CLI.
 *
 * - Overrides replace the file's values. A `--provider` that differs from the
 *   file's provider drops the file's model too (it named a model of the other
 *   provider), unless `--model` is also given.
 * - `llm_config.url` goes to the provider's endpoint variable (`OLLAMA_ENDPOINT`
 *   for Ollama, `LITELLM_BASE_URL` for LiteLLM) when that variable is unset.
 * - Tools the file declares but cannot carry (`requiredTools`) are a problem:
 *   the CLI has no code tools to register for them.
 *
 * @param path - The `.json` agent file.
 * @param overrides - Values from command-line flags.
 * @param env - Environment for secret references and the endpoint variable. Default: `process.env`.
 */
export async function loadCliAgentFile(
  path: string,
  overrides: AgentFileOverrides,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Either.Either<CliAgentFile, AgentFileProblem>> {
  const loaded = await Effect.runPromise(Effect.either(loadAgentFile(path, { env })));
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
    ...file.missingSecrets.map((name) => `secret ${name} is not set; the fields that use it were left out`),
    ...file.ignored.map((field) => `${field} has no Reactive Agents equivalent and has no effect`),
  ];
  if (file.llmUrl !== undefined) {
    const variable = ENDPOINT_ENV[config.provider];
    if (variable === undefined) {
      warnings.push(`llm_config.url ${file.llmUrl} is not applied: provider ${config.provider} has no endpoint setting`);
    } else if (env[variable] === undefined || env[variable] === "") {
      env[variable] = file.llmUrl;
    } else if (env[variable] !== file.llmUrl) {
      warnings.push(`llm_config.url ${file.llmUrl} is not applied: ${variable} is already set to ${env[variable]}`);
    }
  }

  return Either.right({ config, format: file.format, warnings });
}
