/**
 * Auto-feed per-tool `requiresApproval` flags into the approval policy (F2).
 *
 * The kernel approval gate (`shouldGate`) only pauses for tools present in
 * `policy.tools` / matched by `requireFor`. The per-tool `requiresApproval`
 * flag on a ToolDefinition was declared but never wired to the gate — the
 * "fast-follow" that `tool-gating.ts` documents but `builder/types.ts` noted was
 * never done — so `shell-execute` / `code-execute` / `file-write` (all
 * `requiresApproval: true`) ran with zero approval even under a configured
 * policy unless the integrator re-listed each name by hand.
 *
 * This folds those flags in at config assembly. It runs **only when an approval
 * policy exists** (non-breaking: headless agents with no `.withApprovalPolicy`
 * are unaffected; a fail-closed no-policy default is a separate, breaking
 * decision). The caller assembles the list of *registered* tool definitions
 * (built-ins, the terminal/shell tool when enabled, and custom tools) so this
 * stays pure and only gates tools that are actually callable.
 */

import type {
  ApprovalMode,
  AuthoredApprovalPolicy,
  ConfiguredApprovalPolicy,
} from "@reactive-agents/reasoning";
import type { BuilderState } from "../withers/_state.js";

/** The slice of a tool definition that decides whether it needs approval. */
export interface ApprovalFlaggable {
  readonly name: string;
  readonly requiresApproval?: boolean;
  readonly source?: string;
  readonly mutatesExternalState?: boolean;
}

/**
 * True when an approval policy must gate this tool.
 *
 * - Any tool that declares `requiresApproval: true`.
 * - An MCP tool that writes (`mutatesExternalState: true`). MCP tools cannot
 *   declare `requiresApproval`; the MCP-native signal is the server's
 *   `destructiveHint: true` / `readOnlyHint: false` annotation, which
 *   `connectMCPServer` turns into `mutatesExternalState: true`. A server can
 *   only narrow with these hints, so honoring them without trust is safe.
 *
 * An MCP tool whose effect is unknown (no annotation, no operator promise)
 * follows the rule for custom tools that omit the flag: it is NOT gated by
 * default. Gate it by name in `policy.tools` or with `requireFor`. A tool
 * declared read-only is never gated here.
 */
export function toolNeedsApproval(def: ApprovalFlaggable): boolean {
  if (def.requiresApproval === true) return true;
  return def.source === "mcp" && def.mutatesExternalState === true;
}

/** Names of tool definitions that need approval ({@link toolNeedsApproval}). Pure. */
export function requiresApprovalToolNames(
  defs: readonly ApprovalFlaggable[],
): readonly string[] {
  return defs.filter(toolNeedsApproval).map((d) => d.name);
}

/**
 * Union the auto-gated (`requiresApproval: true`) names from the registered tool
 * definitions into an approval policy's configured tool list. Deduplicated.
 */
export function foldApprovalRequiredTools(
  configuredTools: readonly string[],
  registeredDefs: readonly ApprovalFlaggable[],
): readonly string[] {
  return [
    ...new Set([...configuredTools, ...requiresApprovalToolNames(registeredDefs)]),
  ];
}

/**
 * The shell command rules (`["git push"]`) of an approval policy, or
 * `undefined` when there is no policy or it names none.
 *
 * The ONE reader of `policy.commands`. The same list goes to two places: the
 * kernel approval gate (`ApprovalGateConfig.commands`, via
 * {@link configureApprovalPolicy}) and every shell the agent registers
 * (`ShellExecuteConfig.approvalCommands`, via `resolveShellRegistration`). The
 * read-only git/gh shell runs a rule-matched write without asking, so a list
 * that reached the shell but not the gate would run that write unapproved.
 */
export function approvalCommandsOf(
  policy: AuthoredApprovalPolicy | undefined,
): readonly string[] | undefined {
  const commands = policy?.commands;
  return commands !== undefined && commands.length > 0 ? [...commands] : undefined;
}

/**
 * The approval policy an agent runs under, from every builder surface that sets
 * a part of it: `.withApprovalPolicy()`, the tool posture and judge settings of
 * `.withPolicy({ tools })`, and `.withJudgment()` (judge model and timeout).
 * `undefined` when none of them asks for an approval gate. Pure.
 *
 * The ONE merge: the agent and its sub-agents both take their policy from here,
 * so a sub-agent's gated call meets the same judge. The result is still
 * author-stage: `mode` is set only when the author set it. Each runtime decides
 * an unset mode and folds in its own tools with {@link configureApprovalPolicy}.
 * A durable agent's default, `detach`, is not a sub-agent's: a sub-agent has no
 * run store, so it would wait live, without a limit, for a person.
 */
export function resolveApprovalPolicy(
  state: Pick<BuilderState, "_approvalPolicy" | "_policy" | "_judgmentOptions">,
): AuthoredApprovalPolicy | undefined {
  const authored = state._approvalPolicy;
  const toolPolicy = state._policy?.tools;
  const postureIsAuto = toolPolicy?.posture === "auto";
  const judged =
    toolPolicy?.posture === "answer-for-me" ||
    authored?.answerForMe !== undefined ||
    (postureIsAuto && toolPolicy?.answerForMe !== undefined);
  if (authored === undefined && !judged) return undefined;
  if (!judged) return authored;
  const model =
    authored?.answerForMe?.model ?? toolPolicy?.answerForMe?.model ?? state._judgmentOptions?.model;
  // Unset everywhere: the judge uses its backend's default (`defaultAnswerTimeoutMs`).
  const timeoutMs = [
    authored?.answerForMe?.timeoutMs,
    toolPolicy?.answerForMe?.timeoutMs,
    state._judgmentOptions?.timeoutMs,
  ].find((ms) => ms !== undefined && Number.isFinite(ms) && ms > 0);
  return {
    ...authored,
    answerForMe: {
      ...toolPolicy?.answerForMe,
      ...authored?.answerForMe,
      ...(model !== undefined ? { model } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      // Auto Stage-2: restrict judging to unknown-effect calls on System-1 backends only;
      // destructive calls and non-System-1/session-LLM fallbacks always pause for a person.
      ...(postureIsAuto ? { allowedEffects: ["unknown" as const], system1Only: true } : {}),
    },
  };
}

/**
 * Resolve an authored `.withApprovalPolicy()` argument into its configured
 * stage: `mode` decided by the caller, per-tool `requiresApproval` flags folded
 * into `tools` (F2), and the shell command rules from
 * {@link approvalCommandsOf}. Shared by the full runtime (runtime-construction)
 * and sub-agents (`buildLightRuntimeConfig`), so a new policy field reaches both.
 */
export function configureApprovalPolicy(
  authored: AuthoredApprovalPolicy,
  mode: ApprovalMode,
  registeredDefs: readonly ApprovalFlaggable[],
): ConfiguredApprovalPolicy {
  const commands = approvalCommandsOf(authored);
  return {
    mode,
    tools: foldApprovalRequiredTools(authored.tools ?? [], registeredDefs),
    requireFor: authored.requireFor,
    ...(commands !== undefined ? { commands } : {}),
    ...(authored.timeoutMs !== undefined ? { timeoutMs: authored.timeoutMs } : {}),
    ...(authored.answerForMe !== undefined ? { answerForMe: authored.answerForMe } : {}),
    // Block-mode in-process decider. Carried as the raw callback here
    // (serialization-free, like requireFor); the config→envelope mapper
    // (buildRunEnvelopeFromConfig) Effect-wraps it onto the rails.
    onApprove: authored.onApprove,
  };
}
