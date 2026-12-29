import type { ReasoningStep } from "../../../types/index.js";
import { entriesOfKind, executedToolResults, type RunLedger } from "../../ledger/run-ledger.js";
import { isPolicyDeniedToolError } from "../../loop/runner-helpers/recovery-steering.js";
import { callWritesPath, type PostCondition } from "./post-conditions.js";

const EXTRA_POLICY_REFUSAL_RE =
  /\b(?:denied by (?:tool )?policy|access denied|read-only(?:\s+root)?|outside the (?:working )?root|outside the sandbox|out-of-scope absolute path)\b/i;

const ORDINARY_TOOL_ERROR_RE =
  /\b(?:no such file|enoent|filenotfounderror|not found|does not exist|traceback)\b/i;

/** True when `text` describes a harness/path-guard policy refusal rather than an ordinary tool error. */
export function isPolicyRefusalText(text: string | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  if (EXTRA_POLICY_REFUSAL_RE.test(text)) return true;
  if (ORDINARY_TOOL_ERROR_RE.test(text)) return false;
  return isPolicyDeniedToolError(text);
}

interface ActionCall {
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
}

/** True when a write tool call targeting `target` was attempted and refused by harness policy or path guard. */
export function isPolicyRefusedWrite(
  target: string,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (ledger !== undefined) {
    const invocations = new Map<string, { readonly name: string; readonly args?: Record<string, unknown> }>();
    for (const inv of entriesOfKind(ledger, "tool-invocation")) {
      if (inv.toolCallId !== undefined) invocations.set(inv.toolCallId, { name: inv.toolName, args: inv.args });
    }
    for (const r of executedToolResults(ledger)) {
      if (r.success === true || r.toolCallId === undefined) continue;
      const inv = invocations.get(r.toolCallId);
      if (inv === undefined || !callWritesPath({ name: inv.name, arguments: inv.args }, target)) continue;
      if (r.refused === true || r.failureKind === "refused" || isPolicyRefusalText(r.preview)) return true;
    }
  }
  const calls = new Map<string, ActionCall>();
  for (const step of steps) {
    const tc = step.type === "action" ? (step.metadata?.toolCall as ActionCall | undefined) : undefined;
    if (typeof tc?.id === "string" && tc.id.length > 0) calls.set(tc.id, tc);
  }
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs === undefined || (obs.success === true && obs.notExecuted !== true)) continue;
    const linkId = step.metadata?.toolCallId;
    const tc = typeof linkId === "string" ? calls.get(linkId) : undefined;
    if (tc?.name === undefined || !callWritesPath({ name: tc.name, arguments: tc.arguments }, target)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) {
      return true;
    }
  }
  return false;
}

/** True when a call to `toolName` was attempted and refused by harness policy. */
export function isPolicyRefusedToolCall(
  toolName: string,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (ledger !== undefined) {
    for (const r of executedToolResults(ledger)) {
      if (r.toolName === toolName && r.success !== true && (r.refused === true || r.failureKind === "refused" || isPolicyRefusalText(r.preview))) return true;
    }
  }
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs?.toolName !== toolName || (obs.success === true && obs.notExecuted !== true)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) {
      return true;
    }
  }
  return false;
}

/** True when a delivery post-condition was attempted and refused by harness policy or path guard. */
export function isPolicyRefusedCondition(
  condition: PostCondition,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (condition.kind === "ArtifactProduced") return isPolicyRefusedWrite(condition.path, steps, ledger);
  if (condition.kind === "TargetWritten") return isPolicyRefusedWrite(condition.entity, steps, ledger);
  return false;
}
