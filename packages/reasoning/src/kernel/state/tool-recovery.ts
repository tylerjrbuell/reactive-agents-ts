/**
 * kernel/state/tool-recovery.ts — the ONE recovery decision after a tool failure.
 *
 * Two writers used to answer a failed tool call with their own text, in the
 * same guidance kind (`errorRecovery`):
 *  - the reactive-intelligence (RI) controller's tool-failure redirect
 *    ("Stop retrying that call ... change your approach"), and
 *  - the kernel's recovery steer (stall, loop and repeated-failure redirects:
 *    "Retry X with corrected arguments ... Do not finalize yet").
 * The steer replaced the redirect in 14 of 17 forked activations, and when both
 * survived they contradicted each other (guard fork ablation 2026-12-02,
 * finding 1; mechanism audit 2026-12-02, cleanup 2).
 *
 * Now both writers contribute FACTS about the failed call, never text. The
 * writers fold the facts of one turn into one {@link ToolRecoveryDecision}
 * ({@link resolveToolRecovery}), held in the guidance channel's `toolRecovery`
 * kind, which renders its one line. A third writer joined: loop guidance
 * (runner-helpers/loop-guidance.ts) reports a loop on a tool as a fact here,
 * not as its own line; the grounding redirect, when failed tools explain the
 * ungrounded answer, writes here too (decide/grounded-terminal-gate.ts).
 * The branch comes from one deterministic rule ({@link decideToolRecovery}):
 *
 *   1. the call did not run (refused, or the tool executed nothing), or the
 *      loop detector caught the model repeating it without progress → switch
 *   2. a tool-policy refusal (its remedy is in the same tool's arguments) → retry
 *   3. the tool is unavailable (failed BROKEN_TOOL_STREAK times in a row) → switch
 *   4. the call's arguments were rejected (the tool works) → retry
 *   5. a route not yet tried is known (a substitute tool, or one the model named) → switch
 *   6. the same tool failed {@link REPEATED_FAILURE_SWITCH}+ times in a row → switch
 *   7. otherwise (a first failure of a tool that ran) → retry
 *
 * Rule 4 before 6: a call whose arguments keep being rejected is still told to
 * fix its arguments; the RI controller's early stop on an identical repeated
 * call is the backstop there. Pure (no LLM, no clock); golden rule 5.
 */
import type { SignalTarget } from "./signal-ledger.js";

/** What the model is told to do next: fix the same call, or stop repeating it. */
export type ToolRecoveryBranch = "retry" | "switch";

/** Who contributed facts: the kernel's recovery steer or the RI controller's redirect. */
export type ToolRecoverySource = "kernel-steer" | "controller" | "loop-guidance";

/** Which kernel moment raised the steer (wording only; `controller` = the RI redirect alone). */
export type ToolRecoveryTrigger = "stall" | "loop" | "controller";

/** Facts about the failed call. Every field but `tool`/`failedTools`/`repeats` is optional. */
export interface ToolRecoveryFacts {
  /** The tool the decision is about. */
  readonly tool: string;
  /** Every unresolved failed tool, `tool` first or included (named in the line). */
  readonly failedTools: readonly string[];
  /** Consecutive failed attempts of `tool` with no success between (>= 1). */
  readonly repeats: number;
  /** The call never ran (`ObservationResult.notExecuted`). */
  readonly notExecuted?: true;
  /** A tool-policy refusal; `excerpt` is the refusal text that names its remedy. */
  readonly policy?: { readonly excerpt?: string };
  /** Persistently failing (tool-health.ts), and the tool the run already got results from instead. */
  readonly unavailable?: { readonly streak: number; readonly routedVia?: string };
  /** The latest failure rejected the call's arguments. */
  readonly argumentRejected?: true;
  /** A route not yet tried: a substitute tool, or one the model named. */
  readonly route?: string;
  /**
   * The loop detector caught the model repeating calls to `tool` without
   * progress; `note` names the loop (no instruction) and leads the line.
   */
  readonly loop?: { readonly note: string };
}

/** The one decision a turn renders. */
export interface ToolRecoveryDecision {
  readonly branch: ToolRecoveryBranch;
  readonly facts: ToolRecoveryFacts;
  readonly sources: readonly ToolRecoverySource[];
  readonly trigger: ToolRecoveryTrigger;
  /** Redirect progress, e.g. `(1/2)`; only the kernel steer counts redirects. */
  readonly progress?: string;
  /** The one model-visible line. */
  readonly text: string;
}

/** Consecutive failures of one tool at which retrying it is no longer the advice. */
export const REPEATED_FAILURE_SWITCH = 2;

/** THE rule (see the module comment for the order). */
export function decideToolRecovery(f: ToolRecoveryFacts): ToolRecoveryBranch {
  if (f.loop !== undefined) return "switch";
  if (f.notExecuted === true) {
    if (f.argumentRejected === true && f.repeats < REPEATED_FAILURE_SWITCH) return "retry";
    return "switch";
  }
  if (f.policy !== undefined) return "retry";
  if (f.unavailable !== undefined) return "switch";
  if (f.argumentRejected === true) return "retry";
  if (f.route !== undefined) return "switch";
  return f.repeats >= REPEATED_FAILURE_SWITCH ? "switch" : "retry";
}

/**
 * Merge two contributions of one turn. Same tool: the facts add up (flags OR,
 * the longer streak, the first known route). A different tool: the later
 * contribution is the decision.
 */
export function mergeToolRecoveryFacts(prior: ToolRecoveryFacts, next: ToolRecoveryFacts): ToolRecoveryFacts {
  if (prior.tool !== next.tool) return next;
  const policy = next.policy ?? prior.policy;
  const unavailable = next.unavailable ?? prior.unavailable;
  const route = next.route ?? prior.route;
  return {
    tool: next.tool,
    failedTools: [...new Set([...next.failedTools, ...prior.failedTools])],
    repeats: Math.max(prior.repeats, next.repeats),
    ...(prior.notExecuted === true || next.notExecuted === true ? { notExecuted: true as const } : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
    ...(prior.argumentRejected === true || next.argumentRejected === true ? { argumentRejected: true as const } : {}),
    ...(route !== undefined ? { route } : {}),
    ...((next.loop ?? prior.loop) !== undefined ? { loop: next.loop ?? prior.loop } : {}),
  };
}

/** One writer's contribution to the turn's decision. */
export interface ToolRecoveryProposal {
  readonly facts: ToolRecoveryFacts;
  readonly source: ToolRecoverySource;
  readonly trigger: ToolRecoveryTrigger;
  readonly progress?: string;
}

/**
 * Fold a proposal into the turn's prior decision (if any) and decide. The
 * kernel steer's wording (trigger, progress) wins over the controller's.
 */
export function resolveToolRecovery(prior: ToolRecoveryDecision | undefined, p: ToolRecoveryProposal): ToolRecoveryDecision {
  const facts = prior !== undefined ? mergeToolRecoveryFacts(prior.facts, p.facts) : p.facts;
  const sameTool = prior !== undefined && prior.facts.tool === p.facts.tool;
  const sources: ToolRecoverySource[] = sameTool ? [...new Set([...prior.sources, p.source])] : [p.source];
  const kernelPrior = sameTool && prior.trigger !== "controller" ? prior : undefined;
  const trigger = p.trigger !== "controller" ? p.trigger : (kernelPrior?.trigger ?? "controller");
  const progress = p.progress ?? kernelPrior?.progress;
  const branch = decideToolRecovery(facts);
  return {
    branch,
    facts,
    sources,
    trigger,
    ...(progress !== undefined ? { progress } : {}),
    text: toolRecoveryText(branch, facts, trigger, progress),
  };
}

/**
 * The one line. Short and imperative; the retry arms never name another tool
 * and the switch arms never ask to retry the same call.
 */
export function toolRecoveryText(
  branch: ToolRecoveryBranch,
  f: ToolRecoveryFacts,
  trigger: ToolRecoveryTrigger,
  progress?: string,
): string {
  const line = recoveryInstruction(branch, f, trigger, progress);
  return f.loop !== undefined ? `${f.loop.note} ${line}` : line;
}

function recoveryInstruction(
  branch: ToolRecoveryBranch,
  f: ToolRecoveryFacts,
  trigger: ToolRecoveryTrigger,
  progress?: string,
): string {
  const tail = progress !== undefined ? ` ${progress}` : "";
  const loop = trigger === "loop";
  const tool = f.tool;
  const failedList = f.failedTools.length > 0 ? f.failedTools.join(", ") : tool;
  const elsewhere = f.route !== undefined
    ? `Use ${f.route} instead, or answer from the evidence you have.`
    : "Use a different tool or approach, or answer from the evidence you have.";

  if (f.notExecuted === true && branch === "switch") {
    return loop
      ? `Recovery required: loop detected after ${tool} did not run. Do not repeat that call. ${elsewhere}${tail}`
      : `Recovery required: ${tool} did not run (the call was refused or nothing was executed). Do not repeat that call. ${elsewhere}${tail}`;
  }

  // Policy refusal (fix B, 2026-10-23): no alternate tool can lift a denial,
  // so the line re-surfaces the denial's own remedy and points at the SAME tool.
  if (f.policy !== undefined && branch === "retry") {
    const excerpt = f.policy.excerpt;
    const remedy = excerpt !== undefined && excerpt.length > 0 ? ` Its error states the remedy: "${excerpt}".` : "";
    return loop
      ? `Recovery required: loop detected after policy-blocked tool ${tool}.${remedy} ` +
        `Retrying other tools cannot help — fix ${tool}'s own arguments per the error before completion.${tail}`
      : `Recovery required: ${tool} was refused by tool policy.${remedy} ` +
        `Fix ${tool}'s own arguments per that error and retry it — no alternate tool can lift a policy denial. Do not finalize yet.${tail}`;
  }

  // Unavailable tool: never "retry"; when the run already routed around it, say so.
  const down = f.unavailable;
  if (down !== undefined) {
    const what = `${tool} is unavailable (it failed ${down.streak} times in a row)`;
    if (down.routedVia !== undefined) {
      return `Recovery required: ${what} and you already have results from ${down.routedVia}. ` +
        `Do not call ${tool} again; continue the task with the evidence you have.${tail}`;
    }
    return `Recovery required: ${what}; retrying it will not help. ` +
      (f.route !== undefined ? `Use ${f.route} instead, or ` : "") +
      `deliver what you have and state that ${tool} was unavailable.${tail}`;
  }

  if (branch === "retry") {
    return loop
      ? `Recovery required: loop detected after failed tool path (${failedList}). Retry ${tool} with corrected arguments before completion.${tail}`
      : `Recovery required: prior tool path failed (${failedList}). Retry ${tool} with corrected arguments/evidence. Do not finalize yet.${tail}`;
  }

  if (f.route !== undefined) {
    return loop
      ? `Recovery required: loop detected after failed tool path (${failedList}). Try alternate path ${f.route} before completion.${tail}`
      : `Recovery required: prior tool path failed (${failedList}). Try an alternate path now: ${f.route}. Do not finalize yet.${tail}`;
  }

  // A loop on the tool: the calls may have succeeded, so never claim a failure.
  if (f.loop !== undefined) {
    return `Recovery required: do not call ${tool} the same way again. ${elsewhere}${tail}`;
  }

  return loop
    ? `Recovery required: loop detected after ${tool} failed ${f.repeats} times in a row. Do not repeat that call. ${elsewhere}${tail}`
    : `Recovery required: ${tool} failed ${f.repeats} times in a row; repeating the call will not help. ${elsewhere}${tail}`;
}

/**
 * Effect-classifier target for the decision (`classifySignalEffect`): a retry
 * is answered by calling the same tool; a switch by the named route, else by
 * anything but the same call (no single tool to check: `other`).
 */
export function toolRecoveryTarget(d: ToolRecoveryDecision): SignalTarget {
  if (d.branch === "retry") return { policy: "denied-tool-retry", tool: d.facts.tool };
  const route = d.facts.unavailable?.routedVia ?? d.facts.route;
  return route !== undefined ? { policy: "alternate-tool", tool: route } : { policy: "other" };
}
