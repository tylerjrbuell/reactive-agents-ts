/**
 * `rax run` policy flags: workspace, terminal and approval.
 *
 * Each flag maps one-to-one onto a builder option and the agent-file field it
 * shadows:
 *
 *   --workspace <dir>      tools.workspace          .withTools({ workspace })
 *   --workspace-context    tools.workspaceContext   .withTools({ workspaceContext: true })
 *   --terminal             tools.terminal           .withTools({ terminal: true })
 *   --allow-command <cmd>  tools.terminal.additionalCommands
 *   --approve ask|deny     approvalPolicy.mode      .withApprovalPolicy({ mode: "block", onApprove? })
 *
 * A flag is the user's own consent, so it needs no `--trust-file` (an agent
 * file's terminal does). Every enabled capability is named on stderr.
 */
import type { AgentConfig, ReactiveAgentBuilder, ToolsOptions } from "@reactive-agents/runtime";
import { resolve } from "node:path";
import type { TrustPrompt } from "./agent-file.js";

/** The `.withApprovalPolicy()` argument. */
export type ApprovalPolicy = Parameters<ReactiveAgentBuilder["withApprovalPolicy"]>[0];

/** The in-process approval decider (`onApprove`). */
export type ApprovalDecider = NonNullable<ApprovalPolicy["onApprove"]>;

/** `--approve` values. */
export const APPROVE_MODES = ["ask", "deny"] as const;

/**
 * How gated (mutating) tool calls are decided:
 * - `ask`: a person answers y/N on the terminal; no terminal denies.
 * - `deny`: every gated call is refused.
 */
export type ApproveMode = (typeof APPROVE_MODES)[number];

/** True when `value` is an `--approve` mode. */
export const isApproveMode = (value: string): value is ApproveMode =>
  (APPROVE_MODES as readonly string[]).includes(value);

/** The parsed policy flags of `rax run`. */
export interface RunPolicyFlags {
  readonly workspace?: string;
  readonly workspaceContext: boolean;
  readonly terminal: boolean;
  readonly allowCommands: readonly string[];
  readonly approve?: ApproveMode;
}

/** No policy flag given. */
export const NO_RUN_POLICY_FLAGS: RunPolicyFlags = {
  workspaceContext: false,
  terminal: false,
  allowCommands: [],
};

/** What the flags add to the builder, plus the stderr lines naming it. */
export interface RunPolicy {
  /** Passed to `.withTools()`; absent when no tools flag was given. */
  readonly tools?: Pick<ToolsOptions, "workspace" | "workspaceContext" | "terminal">;
  /** Passed to `.withApprovalPolicy()`; absent without `--approve`. */
  readonly approvalPolicy?: ApprovalPolicy;
  /** One line per capability the flags enabled, for stderr. */
  readonly notices: readonly string[];
}

type ToolsFragment = NonNullable<RunPolicy["tools"]>;
type ShellOptions = Exclude<NonNullable<ToolsOptions["terminal"]>, boolean>;

/**
 * Resolve the policy flags against the agent file. Flags override the file's
 * matching fields; the file's other fields stay (its shell timeout, its
 * approval tool list). Pure.
 *
 * @param flags - Parsed `rax run` flags
 * @param file - The admitted agent file, if any
 * @param approver - The decider `--approve ask` installs
 */
export function resolveRunPolicy(
  flags: RunPolicyFlags,
  file: AgentConfig | undefined,
  approver: ApprovalDecider,
): RunPolicy {
  const tools: { -readonly [K in keyof ToolsFragment]: ToolsFragment[K] } = {};
  const notices: string[] = [];

  if (flags.workspace !== undefined) tools.workspace = flags.workspace;
  if (flags.workspaceContext) tools.workspaceContext = true;

  if (flags.terminal) {
    const fileShell = file?.tools?.terminal;
    const fileOptions: ShellOptions | undefined = typeof fileShell === "object" ? { ...fileShell } : undefined;
    if (flags.allowCommands.length > 0) {
      tools.terminal = { ...fileOptions, additionalCommands: [...flags.allowCommands] };
    } else if (fileOptions === undefined) {
      tools.terminal = true;
    }
    const workspace = flags.workspace ?? file?.tools?.workspace;
    const where = workspace !== undefined ? resolve(workspace) : "a temporary sandbox directory";
    const extra = flags.allowCommands.length > 0 ? `; extra commands: ${flags.allowCommands.join(", ")}` : "";
    notices.push(`Terminal enabled (--terminal): the model can run shell-execute in ${where}${extra}`);
  }

  let approvalPolicy: ApprovalPolicy | undefined;
  if (flags.approve !== undefined) {
    // `mode: "block"` decides each gated call in this process. Without
    // `onApprove` the framework refuses every gated call (deny by default).
    approvalPolicy = {
      ...file?.approvalPolicy,
      mode: "block",
      ...(flags.approve === "ask" ? { onApprove: approver } : {}),
    };
    notices.push(
      flags.approve === "ask"
        ? "Approval required (--approve ask): each mutating tool call asks on this terminal; with no terminal it is refused"
        : "Mutating tools refused (--approve deny): every gated tool call is denied",
    );
  }

  return {
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
    ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
    notices,
  };
}

const MAX_ARGS_CHARS = 500;

const describeArgs = (args: unknown): string => {
  const text = JSON.stringify(args) ?? "";
  return text.length > MAX_ARGS_CHARS ? `${text.slice(0, MAX_ARGS_CHARS)}...` : text;
};

/**
 * The `--approve ask` decider. Asks y/N on the terminal, one call at a time.
 * Fails closed: no terminal, no answer before the policy's `timeoutMs`, or a
 * failed prompt all deny.
 *
 * @param prompt - Where to ask (the real terminal by default in `rax run`)
 */
export function makeCliApprover(prompt: TrustPrompt): ApprovalDecider {
  let queue: Promise<unknown> = Promise.resolve();
  const askOnce = async (pending: Parameters<ApprovalDecider>[0]) => {
    const signal = pending.timeoutMs !== undefined ? AbortSignal.timeout(pending.timeoutMs) : undefined;
    try {
      const answer = await prompt.ask(
        `\nApprove ${pending.toolName}? ${describeArgs(pending.args)}\n[y/N] `,
        signal,
      );
      return /^y(es)?$/i.test(answer.trim())
        ? { approve: true }
        : { approve: false, reason: "Denied at the terminal." };
    } catch {
      return { approve: false, reason: "No answer at the terminal; the call was refused." };
    }
  };
  return (pending) => {
    if (!prompt.interactive) {
      return {
        approve: false,
        reason: "No terminal to ask (rax run --approve ask); the call was refused.",
      };
    }
    // Parallel tool calls must not share the terminal: ask in order.
    const next = queue.then(() => askOnce(pending));
    queue = next;
    return next;
  };
}
