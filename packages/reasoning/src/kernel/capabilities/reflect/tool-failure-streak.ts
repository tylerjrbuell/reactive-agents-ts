/**
 * Tool-failure streak — the trailing run of error `tool_result`s on one tool,
 * read by the reactive observer and handed to the controller's
 * tool-failure-streak evaluator (`consecutiveToolFailures`, `failingToolName`).
 *
 * A tool-gate refusal (`refused: true`, decide/tool-call-refusals.ts) is
 * skipped: the call never ran, so it is neither a failure nor a success. H3 at
 * 6a6a7f4d5 (trace 01M6Q3F6Z90Q97DB1C4JMAG9S2): five refused file-writes read
 * as five failures, tool-failure-redirect fired and dispatcher_early_stop ended
 * a correct run.
 *
 * The streak counts BATCHES (assistant turns), not results: parallel failures
 * in one batch are one failed attempt. lh-a0 baseline 2026-11-06 (trace
 * 01M6REXPKJXWABQ9WB081BTBCR): two file-reads of not-yet-written outputs
 * failed in one batch of 11 and read as a 2-streak, which fired the redirect.
 */
import type { KernelMessage } from "../../state/kernel-message.js";
import { contentText } from "@reactive-agents/core";
import { normalizeArgsHash } from "../../../assembly/gather-dedup.js";
import { isArgumentValidationError } from "../act/recovery-hint.js";

/** The trailing same-tool failure streak; `toolName` is undefined when `count` is 0. */
export interface ToolFailureStreak {
  /** Consecutive batches (assistant turns) whose trailing results failed on `toolName`. */
  readonly count: number;
  readonly toolName: string | undefined;
  /**
   * Canonical-argument keys ({@link toolCallArgsKey}) of the failed calls in
   * the streak. The redirect escalates only when the model repeats one of
   * these exact calls (RI census 2026-11-06, residual A: 5 of 6 inspectable
   * post-nudge calls had changed arguments, as the nudge asks).
   */
  readonly failedArgsKeys: readonly string[];
  /**
   * The latest failure in the streak rejected the call's arguments
   * ({@link isArgumentValidationError}): the fix is corrected arguments on the
   * same tool, so RI's redirect must not steer to another tool.
   */
  readonly argumentsRejected?: true;
}

/** Key-order-insensitive identity of a call's arguments (same tool + same key = identical call). */
export const toolCallArgsKey = (args: Readonly<Record<string, unknown>> | undefined): string =>
  normalizeArgsHash(args);

/**
 * Scan `tool_result` messages from the end: skip refusals, stop at the first
 * success or at a change of tool. An assistant message closes a batch; each
 * batch with a failure on the tool adds one.
 */
export function toolFailureStreak(messages: readonly KernelMessage[]): ToolFailureStreak {
  let count = 0;
  let toolName: string | undefined;
  let batchCounted = false;
  const failedCallIds = new Set<string>();
  let argumentsRejected = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      batchCounted = false;
      continue;
    }
    if (m.role !== "tool_result" || m.refused) continue;
    if (!m.isError) break;
    if (toolName === undefined) {
      toolName = m.toolName;
      argumentsRejected = isArgumentValidationError(contentText(m.content));
    }
    if (m.toolName !== toolName) break;
    failedCallIds.add(m.toolCallId);
    if (!batchCounted) {
      count++;
      batchCounted = true;
    }
  }
  const failedArgsKeys: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const call of m.toolCalls ?? []) {
      if (failedCallIds.has(call.id)) failedArgsKeys.push(toolCallArgsKey(call.arguments));
    }
  }
  return { count, toolName, failedArgsKeys, ...(argumentsRejected ? { argumentsRejected: true as const } : {}) };
}

/** The RI controller's tool-failure redirect facts (patch kind `tool-recovery`), read structurally. */
export interface ToolRecoveryPatch {
  readonly tool: string;
  readonly streak: number;
  readonly argumentsRejected?: true;
  readonly route?: string;
}

/**
 * Narrow an applied controller patch to a `tool-recovery` redirect; undefined
 * for any other kind or a malformed payload. Structural (no dependency on the
 * reactive-intelligence package's patch type).
 */
export function toolRecoveryPatchOf(patch: { readonly kind: string; readonly [k: string]: unknown }): ToolRecoveryPatch | undefined {
  if (patch.kind !== "tool-recovery") return undefined;
  const { tool, streak, argumentsRejected, route } = patch;
  if (typeof tool !== "string" || tool.length === 0 || typeof streak !== "number") return undefined;
  return {
    tool,
    streak,
    ...(argumentsRejected === true ? { argumentsRejected: true as const } : {}),
    ...(typeof route === "string" && route.length > 0 ? { route } : {}),
  };
}
