/**
 * sub-agent-result-extract.ts: read a finished sub-agent's tool use and run
 * ledger off its engine result. Moved verbatim out of sub-agent-executor.ts
 * (kept under the file-size bar); the executor is the only caller.
 */
import type { TaskResult } from "@reactive-agents/core";
import type { RunLedger } from "@reactive-agents/reasoning";

// ─── Sub-agent meta-tool blacklist for delegated-tools-used computation ───
//
// These tools are filtered out of `delegatedToolsUsed` because they're
// orchestration plumbing (final-answer/task-complete/checkpoint) or
// optional helpers that should not count as the sub-agent's "real work".
const META_TOOL_NAMES: ReadonlySet<string> = new Set([
  "final-answer",
  "task-complete",
  "context-status",
  "brief",
  "pulse",
  "find",
  "recall",
  "checkpoint",
]);

/** Pull the successful, non-meta tools a sub-agent used from its reasoning steps. */
export const extractDelegatedToolsUsed = (result: TaskResult): string[] => {
  const subReasoningSteps = ((
    result.metadata as { reasoningSteps?: unknown }
  ).reasoningSteps ?? []) as Array<{
    type?: string;
    content?: string;
    metadata?: {
      toolUsed?: string;
      observationResult?: {
        success?: boolean;
        delegatedToolsUsed?: readonly string[];
      };
    };
  }>;
  return [...subReasoningSteps.entries()]
    .flatMap(([index, step]) => {
      if (step.type !== "action") return [] as string[];
      const toolName =
        step.metadata?.toolUsed ??
        (typeof step.content === "string"
          ? step.content.split("(")[0]?.trim()
          : undefined);
      const observationStep = subReasoningSteps[index + 1];
      const observationResult = observationStep?.metadata?.observationResult;
      const succeeded =
        observationStep?.type === "observation"
          ? observationResult?.success !== false
          : true;
      if (!succeeded) return [] as string[];
      const nestedDelegated = Array.isArray(observationResult?.delegatedToolsUsed)
        ? observationResult.delegatedToolsUsed.filter(
            (name): name is string => typeof name === "string" && name.length > 0,
          )
        : [];
      const directTool =
        toolName &&
        !META_TOOL_NAMES.has(toolName) &&
        toolName !== "spawn-agent" &&
        !toolName.startsWith("agent-")
          ? [toolName]
          : [];
      return [...directTool, ...nestedDelegated];
    })
    .filter((toolName, index, arr) => arr.indexOf(toolName) === index);
};

/**
 * The child's run-scoped RunLedger off its TaskResult (Wave C.2 slice 1 put it
 * there). Guarded, not cast: a child that recorded nothing (or a shape drift)
 * degrades to undefined rather than crossing a non-array into the parent's
 * ledger merge.
 */
export const extractChildRunLedger = (result: TaskResult): RunLedger | undefined => {
  const ledger = (result.metadata as { runLedger?: unknown }).runLedger;
  return Array.isArray(ledger) ? (ledger as RunLedger) : undefined;
};
