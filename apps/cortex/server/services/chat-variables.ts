/**
 * `{{tokens}}` in a chat session's persona, system prompt and task context, resolved through the SAME
 * resolver and scope chain as a desk run (`resolveTemplate`): supplied values, the agent's own variable
 * defaults, global variables, then built-ins.
 *
 * - Text without a token passes through byte for byte (a user who never used templates sees no change).
 * - A plain token nothing satisfies stays literal and is reported in `warnings` (one line for the session
 *   info); the chat still builds.
 * - A `{{secret.NAME}}` here is an error, never a substitution: what the model sees is recorded in events,
 *   so a secret resolves only in MCP server settings (`revealMcpSecrets`). Same rule and wording as a run.
 */
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { ChatTemplateError } from "../errors.js";
import { runtimeScopes } from "./global-variables.js";
import { parseVariableDefs, resolveTemplate, unresolvedMessage, type VariableDef, type VariableScope } from "./resolve-template.js";
import { scanAllTokens } from "./variable-usage.js";

/** The fields of the build params a chat template can sit in. */
type TemplateFields = Pick<BuildCortexAgentParams, "persona" | "systemPrompt" | "taskContext">;

/** Result of {@link resolveChatTemplates}. */
export type ChatTemplateResult =
  | { readonly ok: true; readonly params: BuildCortexAgentParams; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * The chat session build's entry point: `params` with templates resolved through the runtime scope chain
 * (globals, then built-ins) and the session config's own `variables` / `variableValues`.
 * Throws {@link ChatTemplateError} for a `{{secret.*}}` (the build rejects, the turn reports it).
 */
export function templateChatParams(
  params: BuildCortexAgentParams,
  sessionId: string,
  agentConfig: Record<string, unknown>,
): { params: BuildCortexAgentParams; warnings: readonly string[] } {
  const workspace = typeof agentConfig.workspace === "string" ? agentConfig.workspace : undefined;
  const r = resolveChatTemplates(
    params,
    runtimeScopes({ agentName: `chat-${sessionId.slice(0, 8)}`, workspace }),
    parseVariableDefs(agentConfig.variables),
    scalarRecord(agentConfig.variableValues),
  );
  if (!r.ok) throw new ChatTemplateError({ message: r.error });
  return { params: r.params, warnings: r.warnings };
}

/** A session config's `variableValues` as string and number values; anything else is dropped. */
export function scalarRecord(v: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) if (typeof x === "string" || typeof x === "number") out[k] = x;
  }
  return out;
}

/**
 * `params` with the tokens in persona, system prompt and task context substituted.
 *
 * @param scopes - The chain after the agent's own definitions (`runtimeScopes(...)`: globals, then built-ins).
 * @param variables - The session config's own variable definitions (optional).
 * @param variableValues - Values supplied for them (optional).
 */
export function resolveChatTemplates(
  params: BuildCortexAgentParams,
  scopes: readonly VariableScope[],
  variables: readonly VariableDef[] = [],
  variableValues: Readonly<Record<string, string | number>> = {},
): ChatTemplateResult {
  const fields: TemplateFields = {
    ...(params.persona ? { persona: params.persona } : {}),
    ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
    ...(params.taskContext ? { taskContext: params.taskContext } : {}),
  };
  if (scanAllTokens(fields).length === 0) return { ok: true, params, warnings: [] };
  const r = resolveTemplate(fields, variables, variableValues, scopes);
  const secrets = r.unresolved.filter((n) => n.startsWith("secret."));
  if (secrets.length > 0) return { ok: false, error: unresolvedMessage(secrets) };
  const plain = r.unresolved;
  return {
    ok: true,
    params: { ...params, ...r.value },
    warnings: plain.length > 0 ? [unresolvedMessage(plain)] : [],
  };
}
