/**
 * sub-agent-result-extract.ts: read a finished sub-agent's tool use and run
 * ledger off its engine result. Moved verbatim out of sub-agent-executor.ts
 * (kept under the file-size bar); the executor is the only caller.
 */
import { META_TOOLS, type TaskResult } from "@reactive-agents/core";
import type { RunLedger } from "@reactive-agents/reasoning";

// The core `META_TOOLS` set (final-answer, task-complete, todo, checkpoint, ...)
// is filtered out of `delegatedToolsUsed`: orchestration plumbing and optional
// helpers are not the sub-agent's "real work".

/** Pull the successful, non-meta tools a sub-agent used from its reasoning steps. */
export const extractDelegatedToolsUsed = (result: { readonly metadata?: unknown }): string[] => {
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
        !META_TOOLS.has(toolName) &&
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
