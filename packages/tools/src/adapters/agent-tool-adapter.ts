import { Effect, Schema } from "effect";
import { errorMessage, type AgentDefinition, type Capability } from "@reactive-agents/core";
import type { ToolDefinition, ToolParameter } from "../types.js";
import { ToolExecutionError } from "../errors.js";
import { isBackgroundSpawnResult } from "./manage-agents-tool.js";

/** Name of the `spawn-agent` tool. */
export const SPAWN_AGENT_TOOL_NAME = "spawn-agent";
/** Name of the `spawn-agents` tool. */
export const SPAWN_AGENTS_TOOL_NAME = "spawn-agents";

/**
 * Default sub-agent recursion depth cap.
 *
 * Override per-agent via `withDynamicSubAgents({ maxRecursionDepth: N })`,
 * or globally via the `REACTIVE_AGENTS_MAX_RECURSION_DEPTH` env var. The
 * default of 3 protects against runaway agent fanout while allowing
 * non-trivial multi-agent hierarchies.
 *
 * Stage 5 fix (FIX-7): prior to W7 this was a fixed compile-time constant,
 * silently capping any deep agent hierarchy regardless of user intent.
 */
export const DEFAULT_MAX_RECURSION_DEPTH = 3;

/** Resolve the recursion depth cap from env / explicit config / default. */
export function resolveMaxRecursionDepth(override?: number): number {
  if (typeof override === "number" && override > 0) return override;
  const envVal = process.env["REACTIVE_AGENTS_MAX_RECURSION_DEPTH"];
  if (envVal) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_RECURSION_DEPTH;
}

/** @deprecated Use `resolveMaxRecursionDepth()` for read-time configurability. */
export const MAX_RECURSION_DEPTH = DEFAULT_MAX_RECURSION_DEPTH;

/** Maximum characters of parent context to forward to sub-agents. */
export const MAX_PARENT_CONTEXT_CHARS = 2000;

/**
 * Optional tools to force into every sub-agent scope.
 *
 * This is empty by default because light runtimes used by delegated sub-agents
 * do not register memory meta-tools like recall.
 */
export const ALWAYS_INCLUDE_TOOLS: readonly string[] = [];

/** Maximum characters per individual tool result summary. */
const MAX_TOOL_RESULT_CHARS = 200;

// ─── Parent Context ───

export interface ParentContextItem {
  /** Tool name that produced the result */
  readonly toolName: string;
  /** Summary of the tool result (will be truncated to MAX_TOOL_RESULT_CHARS) */
  readonly result: string;
}

export interface ParentContext {
  /** Recent tool results from the parent agent */
  readonly toolResults?: readonly ParentContextItem[];
  /** Working memory items from the parent agent */
  readonly workingMemory?: readonly string[];
  /** Parent's current task description */
  readonly taskDescription?: string;
}

/**
 * Build a structured prefix string from parent context for injection into
 * sub-agent system prompts. Returns empty string if no context is provided.
 * Output is bounded to MAX_PARENT_CONTEXT_CHARS.
 */
export const buildParentContextPrefix = (ctx: ParentContext | undefined): string => {
  if (!ctx) return "";

  const sections: string[] = [];

  if (ctx.taskDescription) {
    sections.push(`Parent task: ${ctx.taskDescription.slice(0, 200)}`);
  }

  if (ctx.toolResults && ctx.toolResults.length > 0) {
    const items = ctx.toolResults.map((tr) => {
      const result = tr.result.length > MAX_TOOL_RESULT_CHARS
        ? tr.result.slice(0, MAX_TOOL_RESULT_CHARS) + "..."
        : tr.result;
      return `- ${tr.toolName}: ${result}`;
    });
    sections.push("Tool results:\n" + items.join("\n"));
  }

  if (ctx.workingMemory && ctx.workingMemory.length > 0) {
    sections.push("Working memory:\n" + ctx.workingMemory.map((m) => `- ${m}`).join("\n"));
  }

  if (sections.length === 0) return "";

  let prefix = "PARENT CONTEXT (use this data to avoid re-fetching):\n" + sections.join("\n\n");

  if (prefix.length > MAX_PARENT_CONTEXT_CHARS) {
    prefix = prefix.slice(0, MAX_PARENT_CONTEXT_CHARS - 3) + "...";
  }

  return prefix;
};

// ─── Sub-Agent Configuration ───

export interface SubAgentConfig {
  /** Display name for the sub-agent */
  readonly name: string;
  /** Description of what this sub-agent does */
  readonly description?: string;
  /** LLM provider override */
  readonly provider?: string;
  /** Model override */
  readonly model?: string;
  /** Subset of parent's tools this sub-agent can access */
  readonly tools?: readonly string[];
  /** Max reasoning iterations (default: 3 when not set; user-configured value is fully honored) */
  readonly maxIterations?: number;
  /**
   * Max recursion depth for nested sub-agent delegation (default: 3, override
   * via `REACTIVE_AGENTS_MAX_RECURSION_DEPTH` env var). Stage 5 W7 FIX-7:
   * configurable instead of the prior compile-time hardcode.
   */
  readonly maxRecursionDepth?: number;
  /** Focused system prompt for this sub-agent */
  readonly systemPrompt?: string;
  /** Optional persona for steering sub-agent behavior */
  readonly persona?: {
    readonly role?: string;
    readonly instructions?: string;
    readonly tone?: string;
    readonly background?: string;
  };
}

/**
 * The `spawn-agent` tool's return value — i.e. what gets `JSON.stringify`'d into
 * the observation the MODEL reads (and what the tool cache / observation memory
 * stores). Keep it small and model-relevant: telemetry-shaped payloads must NOT
 * ride here. The child's dashboard specifically travels out-of-band via
 * `ChildDashboardRegistry.record()` in `sub-agent-executor.ts`, never on this shape.
 */
export interface SubAgentResult {
  readonly subAgentName: string;
  readonly success: boolean;
  readonly summary: string;
  readonly tokensUsed: number;
  readonly stepsCompleted?: number;
  /** Successful non-meta tools the sub-agent used while completing the task. */
  readonly delegatedToolsUsed?: readonly string[];
  /** Scratchpad keys forwarded to the parent with a `sub:<agentName>:` prefix */
  readonly forwardedScratchpadKeys?: readonly string[];
  /**
   * The child's run-scoped RunLedger (Wave C.2), already stamped
   * `sub-agent:<name>` by the executor, so the parent's kernel can merge the
   * child's tool calls / artifacts / verdicts into its OWN ledger under that
   * provenance. Before this a sub-agent's work left no trace in its parent
   * beyond a summary string (DEBT-REGISTER §3).
   *
   * Typed `unknown` because `@reactive-agents/tools` must not depend on
   * `@reactive-agents/reasoning`, where `RunLedger` is declared — tools is a
   * pass-through CARRIER here; the kernel's ledger projection narrows it back to
   * `RunLedger` (`kernel/ledger/step-projection.ts`). It never reads this field.
   */
  readonly childRunLedger?: unknown;
  /** The child's completion verdict (Wave 5.3), used to prevent delegation laundering. */
  readonly completionStatus?: "completed" | "partial" | "abstained" | "failed";
  /** Marker that the child's deliverable was synthesized by the harness. */
  readonly harnessAuthoredOutput?: boolean;
  /** Marker that the child was terminated by budget. */
  readonly budgetTerminalPartial?: boolean;
  /** Advisory warning from the child's terminal verification. */
  readonly verificationWarning?: string;
  /**
   * Registry id of the child (`<parent.runId>.<name>-<8hex>`), stamped by the runtime when
   * it registers the child. Out-of-band carrier for later check/steer/stop tools;
   * like `childRunLedger` it is stripped by {@link subAgentResultForDisplay}, so
   * the model-facing observation text is unchanged.
   */
  readonly childId?: string;
}

/**
 * Drop the `childRunLedger` and `childId` carriers from one result object (no-op if absent).
 * `childId` is dropped unless the object is a `BackgroundSpawnResult`
 * ({@link isBackgroundSpawnResult}), which carries it for the model on purpose.
 */
const stripChildLedger = (obj: Record<string, unknown>): Record<string, unknown> => {
  const dropId = "childId" in obj && !isBackgroundSpawnResult(obj);
  if (!("childRunLedger" in obj) && !dropId) return obj;
  if (dropId) {
    const { childRunLedger: _ledger, childId: _id, ...rest } = obj;
    return rest;
  }
  const { childRunLedger: _ledger, ...rest } = obj;
  return rest;
};

/**
 * A sub-agent tool result as the MODEL should see it — without the
 * `childRunLedger` carrier (Wave C.2). That field exists only to cross the
 * child's ledger into the parent's ledger merge; it is potentially large (every
 * child tool call + preview) and pure noise in the parent model's context. The
 * tool-observation builders serialize THIS, not the raw result, so the model
 * reads the summary and delegated tools while the merge still gets the full
 * ledger off the untrimmed result.
 *
 * Handles BOTH shapes a delegation tool returns: `spawn-agent`'s single
 * `SubAgentResult`, and `spawn-agents`' batch `{ results: SubAgentResult[],
 * summary }` — the carrier is stripped from each nested result too, so a
 * parallel dispatch doesn't leak N child ledgers into the model. A non-object /
 * non-delegation result passes through unchanged.
 */
export const subAgentResultForDisplay = (result: unknown): unknown => {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const obj = result as Record<string, unknown>;
  // Batch shape: strip each nested result.
  if (Array.isArray(obj.results)) {
    return {
      ...obj,
      results: (obj.results as unknown[]).map((r) =>
        typeof r === "object" && r !== null && !Array.isArray(r)
          ? stripChildLedger(r as Record<string, unknown>)
          : r,
      ),
    };
  }
  return stripChildLedger(obj);
};

/**
 * Every child ledger a delegation tool result carries, flattened (Wave C.2).
 * Each child's ledger is already provenance-stamped `sub-agent:<name>` by the
 * executor, so concatenating a batch's children is safe — the parent's merge
 * re-bases their seqs. Returns `[]` for a non-delegation result (or a batch
 * whose children recorded nothing), so callers never special-case the shape.
 *
 * Typed `unknown[]` because the ledger's real type lives in
 * `@reactive-agents/reasoning`, which tools must not depend on; the kernel /
 * engine narrows the entries back to `RunLedger`.
 */
export const subAgentChildLedgerEntries = (result: unknown): readonly unknown[] => {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return [];
  const obj = result as Record<string, unknown>;
  if (Array.isArray(obj.results)) {
    return (obj.results as unknown[]).flatMap((r) => subAgentChildLedgerEntries(r));
  }
  const ledger = obj.childRunLedger;
  return Array.isArray(ledger) ? ledger : [];
};

/**
 * A child's completion envelope as it crosses the tools boundary (Wave 5.3).
 * Structural (not the reasoning `CompletionEnvelope` type) because tools must
 * not depend on `@reactive-agents/reasoning` — the kernel narrows these into a
 * real envelope at the parent terminal join. Only present when the executor
 * stamped a verdict; absent = pre-envelope result, never treated as evidence.
 */
export interface SubAgentChildEnvelope {
  readonly completionStatus: "completed" | "partial" | "abstained" | "failed";
  readonly harnessAuthoredOutput?: boolean;
  readonly budgetTerminalPartial?: boolean;
  readonly verificationWarning?: string;
}

const ENVELOPE_STATUSES: ReadonlySet<unknown> = new Set([
  "completed",
  "partial",
  "abstained",
  "failed",
]);

/**
 * Every child completion envelope a delegation tool result carries, flattened
 * (Wave 5.3 — the delegation-laundering join). Mirrors
 * `subAgentChildLedgerEntries`: handles `spawn-agent`'s single
 * `SubAgentResult` AND `spawn-agents`' batch `{ results: [...] }`, so a
 * parallel dispatch's partial child still caps the parent. Returns `[]` for a
 * non-delegation result or a result with no stamped verdict.
 */
export const subAgentChildEnvelopes = (result: unknown): readonly SubAgentChildEnvelope[] => {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return [];
  const obj = result as Record<string, unknown>;
  if (Array.isArray(obj.results)) {
    return (obj.results as unknown[]).flatMap((r) => subAgentChildEnvelopes(r));
  }
  if (!ENVELOPE_STATUSES.has(obj.completionStatus)) return [];
  const envelope: SubAgentChildEnvelope = {
    completionStatus: obj.completionStatus as SubAgentChildEnvelope["completionStatus"],
  };
  return [
    {
      ...envelope,
      ...(typeof obj.harnessAuthoredOutput === "boolean"
        ? { harnessAuthoredOutput: obj.harnessAuthoredOutput }
        : {}),
      ...(typeof obj.budgetTerminalPartial === "boolean"
        ? { budgetTerminalPartial: obj.budgetTerminalPartial }
        : {}),
      ...(typeof obj.verificationWarning === "string" ? { verificationWarning: obj.verificationWarning } : {}),
    },
  ];
};

/**
 * Directive prefix prepended to every sub-agent's system prompt to orient it as
 * a focused, tool-using worker that returns a complete final answer.
 *
 * Exported so the Effect-native delegation path (`sub-agent-executor.ts`) can
 * compose the identical prompt the Promise-based `createSubAgentExecutor` builds
 * — one source of truth, no drift between the two entry points.
 */
export const SUB_AGENT_DIRECTIVE = `You are a focused sub-agent. Complete your assigned task efficiently:
- Use tools when they help. Do not explain what you're about to do — just do it.
- When you have the answer, respond with FINAL ANSWER: <your complete result>.
- Include raw values (numbers, code, data) in your answer — not descriptions of them.
- Do not ask follow-up questions. Do not offer alternatives.`;

/** Raw output shape a sub-agent execution returns before summary finalization. */
export interface SubAgentRawResult {
  readonly output: string;
  readonly success: boolean;
  readonly tokensUsed: number;
  readonly stepsCompleted?: number;
  readonly delegatedToolsUsed?: readonly string[];
  readonly scratchpadEntries?: ReadonlyMap<string, string> | Map<string, string>;
  /** The child's run-scoped, provenance-stamped RunLedger. See {@link SubAgentResult.childRunLedger}. */
  readonly childRunLedger?: unknown;
  /** The child's completion envelope (Wave 5.3) — passed from executor to finalizer. */
  readonly completionEnvelope?: {
    readonly completionStatus: "completed" | "partial" | "abstained" | "failed";
    readonly harnessAuthoredOutput?: boolean;
    readonly budgetTerminalPartial?: boolean;
    readonly verificationWarning?: string;
  };
}

/**
 * Compose the sub-agent's system prompt: directive + parent-context prefix +
 * the config's own system prompt. Shared by the Promise executor and the
 * Effect-native delegation path so both produce byte-identical prompts.
 */
export const composeSubAgentDirectivePrompt = (
  configSystemPrompt: string | undefined,
  parentCtx: ParentContext | undefined,
): string => {
  const parentPrefix = buildParentContextPrefix(parentCtx);
  const parts: string[] = [SUB_AGENT_DIRECTIVE];
  if (parentPrefix) parts.push(parentPrefix);
  if (configSystemPrompt) parts.push(configSystemPrompt);
  return parts.join("\n\n");
};

/** Compute the effective tool whitelist (baseTools ∪ ALWAYS_INCLUDE_TOOLS). */
export const computeEffectiveTools = (
  tools: readonly string[] | undefined,
): readonly string[] | undefined =>
  tools !== undefined ? [...new Set([...tools, ...ALWAYS_INCLUDE_TOOLS])] : undefined;

/** The structured refusal returned when the recursion cap is hit. */
export const subAgentDepthRefusal = (
  name: string,
  maxRecursionDepth: number,
): SubAgentResult => ({
  subAgentName: name,
  success: false,
  summary: `Maximum agent recursion depth (${maxRecursionDepth}) exceeded`,
  tokensUsed: 0,
});

/**
 * Turn a raw sub-agent execution result into the structured `SubAgentResult`
 * the parent sees: strip ReAct markers, cap the summary, forward scratchpad
 * keys. Shared by both delegation entry points.
 */
export const finalizeSubAgentResult = (
  config: { readonly name: string },
  raw: SubAgentRawResult,
  parentScratchpadWriter?: (key: string, value: string) => void,
): SubAgentResult => {
  const forwardedKeys: string[] = [];
  if (raw.scratchpadEntries && parentScratchpadWriter) {
    for (const [key, value] of raw.scratchpadEntries) {
      const forwardedKey = `sub:${config.name}:${key}`;
      parentScratchpadWriter(forwardedKey, value);
      forwardedKeys.push(forwardedKey);
    }
  }

  let summary = raw.output;
  summary = summary
    .replace(/^(?:\*{0,2})final\s*answer(?:\*{0,2})\s*[:：]?\s*/i, "")
    .replace(/^(Thought:\s*|Answer:\s*)/i, "")
    .trim();
  if (summary.length <= 500) {
    // already clean
  } else if (summary.length > 1200) {
    const head = summary.slice(0, 600);
    const tail = summary.slice(-400);
    summary = `${head}\n...[${summary.length - 1000} chars omitted]...\n${tail}`;
  }

  if (forwardedKeys.length > 0) {
    summary += `\n\n[Scratchpad keys forwarded to parent: ${forwardedKeys.join(", ")}]`;
  }

  return {
    subAgentName: config.name,
    success: raw.success,
    summary,
    tokensUsed: raw.tokensUsed,
    stepsCompleted: raw.stepsCompleted,
    delegatedToolsUsed: raw.delegatedToolsUsed,
    forwardedScratchpadKeys: forwardedKeys.length > 0 ? forwardedKeys : undefined,
    ...(raw.childRunLedger !== undefined ? { childRunLedger: raw.childRunLedger } : {}),
    ...(raw.completionEnvelope !== undefined
      ? {
          completionStatus: raw.completionEnvelope.completionStatus,
          harnessAuthoredOutput: raw.completionEnvelope.harnessAuthoredOutput,
          budgetTerminalPartial: raw.completionEnvelope.budgetTerminalPartial,
          verificationWarning: raw.completionEnvelope.verificationWarning,
        }
      : {}),
  };
};

/**
 * Create a sub-agent executor that delegates tasks to a sub-agent.
 * Returns a structured summary instead of raw output.
 *
 * The `executeFn` is provided by the caller (builder.ts) to avoid circular
 * imports between tools and runtime packages. It creates the runtime and
 * runs the task against it.
 */
export const createSubAgentExecutor = (
  config: SubAgentConfig,
  executeFn: (opts: {
    agentId: string;
    provider?: string;
    model?: string;
    maxIterations?: number;
    enableMemory?: boolean;
    enableDebrief?: boolean;
    enableReactiveIntelligence?: boolean;
    systemPrompt?: string;
    persona?: {
      role?: string;
      instructions?: string;
      tone?: string;
      background?: string;
    };
    enableReasoning: boolean;
    enableTools: boolean;
    task: string;
    name: string;
    /** Whitelist of tool names — only these tools are available to the sub-agent. */
    allowedTools?: readonly string[];
  }) => Promise<{
    output: string;
    success: boolean;
    tokensUsed: number;
    stepsCompleted?: number;
    delegatedToolsUsed?: readonly string[];
    /** Scratchpad entries written by the sub-agent during execution */
    scratchpadEntries?: ReadonlyMap<string, string> | Map<string, string>;
  }>,
  depth: number = 0,
  parentContextProvider?: () => ParentContext | undefined,
  /** Optional writer to forward sub-agent scratchpad entries to the parent */
  parentScratchpadWriter?: (key: string, value: string) => void,
): ((task: string | Record<string, unknown>) => Promise<SubAgentResult>) => {
  return async (rawTask: string | Record<string, unknown>): Promise<SubAgentResult> => {
    // Normalize input — accept both string and object (e.g. { query: "..." })
    const task: string =
      typeof rawTask === "string"
        ? rawTask
        : typeof (rawTask as Record<string, unknown>).query === "string"
          ? ((rawTask as Record<string, unknown>).query as string)
          : typeof (rawTask as Record<string, unknown>).task === "string"
            ? ((rawTask as Record<string, unknown>).task as string)
            : JSON.stringify(rawTask);
    const maxRecursionDepth = resolveMaxRecursionDepth(config.maxRecursionDepth);
    if (depth >= maxRecursionDepth) {
      return subAgentDepthRefusal(config.name, maxRecursionDepth);
    }

    try {
      // Compose system prompt: directive + parent context prefix + configured system prompt
      const parentCtx = parentContextProvider?.();
      const composedSystemPrompt = composeSubAgentDirectivePrompt(
        config.systemPrompt,
        parentCtx,
      );

      const effectiveTools = computeEffectiveTools(config.tools);

      const subAgentDefaults = {
        maxIterations: 3,
        enableMemory: false,
        enableDebrief: false,
        enableReactiveIntelligence: true,
      };

      // Honor user-configured maxIterations; fall back to default of 3.
      const effectiveMaxIter = config.maxIterations ?? subAgentDefaults.maxIterations;

      const result = await executeFn({
        agentId: `sub-${config.name}-${Date.now()}`,
        provider: config.provider,
        model: config.model,
        maxIterations: effectiveMaxIter,
        enableMemory: subAgentDefaults.enableMemory,
        enableDebrief: subAgentDefaults.enableDebrief,
        enableReactiveIntelligence: subAgentDefaults.enableReactiveIntelligence,
        systemPrompt: composedSystemPrompt,
        persona: config.persona,
        enableReasoning: true,
        enableTools: true,
        task,
        // Step 2: Explicitly pass config.name so log prefix uses the configured name,
        // matching the dynamic spawn-agent path which also forwards opts.name.
        name: config.name,
        allowedTools: effectiveTools,
      });

      // Finalize: forward scratchpad keys, strip ReAct artifacts, cap summary.
      return finalizeSubAgentResult(config, result, parentScratchpadWriter);
    } catch (error) {
      return {
        subAgentName: config.name,
        success: false,
        summary: errorMessage(error),
        tokensUsed: 0,
      };
    }
  };
};

const deriveInputSchemaFromCapabilities = (
  capabilities: readonly Capability[]
): ToolParameter[] => {
  const params: ToolParameter[] = [];

  for (const cap of capabilities) {
    if (cap.type === "tool") {
      params.push({
        name: "toolName",
        type: "string" as const,
        description: `Tool to invoke: ${cap.name}`,
        required: true,
      });
    }
  }

  params.push({
    name: "input",
    type: "string" as const,
    description: "The task or question to give the agent — a plain natural-language string. Example: \"Explain how a hash table works\".",
    required: true,
  });

  if (capabilities.some((c) => c.type === "reasoning")) {
    params.push({
      name: "reasoning",
      type: "boolean" as const,
      description: "Include reasoning trace in response",
      required: false,
      default: false,
    });
  }

  if (capabilities.some((c) => c.type === "memory")) {
    params.push({
      name: "remember",
      type: "boolean" as const,
      description: "Store result in memory",
      required: false,
      default: true,
    });
  }

  if (params.length === 0) {
    params.push({
      name: "input",
      type: "string" as const,
      description: "The task or question to give the agent — a plain natural-language string.",
      required: true,
    });
  }

  return params;
};

/**
 * The optional `model` parameter, present only when the developer allowed
 * models (`allowedModels` non-empty): enumerated, so the parent picks from the
 * list and can never name a model the developer did not allow.
 */
const spawnModelParameter = (allowedModels: readonly string[]): ToolParameter => ({
  name: "model",
  type: "string" as const,
  description:
    `Optional model for this sub-agent. One of: ${allowedModels.join(", ")}. ` +
    "Omit to run it on your own model.",
  required: false,
  enum: [...allowedModels],
});

/** Text shared by the `access` parameter and the per-task `access` entry. */
const SPAWN_ACCESS_TEXT =
  "'read-only' limits the sub-agent to tools declared read-only (use it for pure research or " +
  "inspection). 'inherit' (default) keeps the tools it was offered. You can only tighten access: " +
  "if the developer's policy is already read-only, 'inherit' does not loosen it.";

/** Text shared by the `background` parameter and the per-task `background` entry. */
const SPAWN_BACKGROUND_TEXT =
  "start the child and return its id at once; before you answer, call manage-agents with action await to collect the result";

/** The optional `background` parameter of `spawn-agent`. */
const spawnBackgroundParameter: ToolParameter = {
  name: "background",
  type: "boolean" as const,
  description: `Optional: ${SPAWN_BACKGROUND_TEXT}`,
  required: false,
  default: false,
};

/** The optional `access` parameter of `spawn-agent`: enumerated, tighten-only. */
const spawnAccessParameter: ToolParameter = {
  name: "access",
  type: "string" as const,
  description: `Optional tool access level for this sub-agent. ${SPAWN_ACCESS_TEXT}`,
  required: false,
  enum: ["inherit", "read-only"],
};

/**
 * Default time a blocking `spawn-agent` call may run before the tool timeout
 * interrupts its child: 10 min. A child with `maxIterations` 8 on a local model
 * legitimately takes 60-200 s; the old 120 s cap killed healthy children and
 * prompted the parent to re-spawn duplicates. `background: true` spawns return
 * at once and are not bound by it.
 */
export const DEFAULT_SPAWN_AGENT_TIMEOUT_MS = 600_000;

/**
 * Default time a blocking `spawn-agents` call may run: 15 min. Larger than
 * {@link DEFAULT_SPAWN_AGENT_TIMEOUT_MS} because N children may queue behind one
 * local model or a `maxConcurrency` cap.
 */
export const DEFAULT_SPAWN_AGENTS_TIMEOUT_MS = 900_000;

/** Options shared by {@link createSpawnAgentTool} and {@link createSpawnAgentsTool}. */
export interface SpawnToolOptions {
  /**
   * Tool timeout in ms for a blocking call. On expiry the tool call fails with
   * `ToolTimeoutError` and the child fibers are interrupted. Non-positive or
   * non-finite values are ignored and the default applies.
   */
  readonly timeoutMs?: number;
}

const resolveSpawnTimeout = (timeoutMs: number | undefined, fallback: number): number =>
  typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : fallback;

/**
 * Create the `spawn-agent` tool definition used when `.withDynamicSubAgents()`
 * is enabled on the builder. The handler is registered separately by the
 * builder so it can capture the parent's provider/model config as a closure.
 *
 * @param allowedModels Model ids the parent may assign to a sub-agent. When
 *   non-empty the tool gains an enumerated `model` parameter; when absent or
 *   empty the schema is unchanged. The handler must check the choice with
 *   `resolveSpawnModel` ({@link ./spawn-delegation-guard.ts}).
 * @param options Optional {@link SpawnToolOptions}; `timeoutMs` defaults to
 *   {@link DEFAULT_SPAWN_AGENT_TIMEOUT_MS}.
 */
export const createSpawnAgentTool = (
  allowedModels?: readonly string[],
  options?: SpawnToolOptions,
): ToolDefinition => ({
  name: SPAWN_AGENT_TOOL_NAME,
  description:
    "Spawn a sub-agent to handle a self-contained subtask. The sub-agent automatically " +
    "inherits all parent capabilities (tools, MCP servers, model, reasoning, guardrails) " +
    "and runs with a fresh context window. Just describe the task — the framework handles " +
    "all infrastructure. Optionally steer the sub-agent's approach with role/instructions. " +
    "Use 'tools' to restrict which tools the sub-agent can access. " +
    "With background: true it returns its id at once; call manage-agents await before you answer." +
    (allowedModels !== undefined && allowedModels.length > 0 ? " Use 'model' to pick which model it runs on." : ""),
  parameters: [
    {
      name: "task",
      type: "string" as const,
      description:
        "Complete, self-contained task description. The sub-agent has ZERO knowledge of " +
        "your conversation — you MUST include ALL specific values it needs: phone numbers, " +
        "email addresses, URLs, repository names, file paths, IDs, usernames, dates, etc. " +
        "Never say 'send to the user' — say 'send to +1234567890'. Never say 'the repo' — " +
        "say 'github.com/owner/repo'. The sub-agent cannot ask you for clarification. " +
        "Example: 'Fetch the 5 latest commits from github.com/owner/repo, summarize them " +
        "in 3 bullet points, then send the summary via Signal to +1234567890'",
      required: true,
    },
    {
      name: "name",
      type: "string" as const,
      description:
        "Descriptive kebab-case name for this sub-agent (e.g., 'commit-summarizer', " +
        "'signal-notifier', 'code-reviewer'). Appears in logs and metrics. " +
        "MUST reflect the sub-agent's specific purpose — never use generic names.",
      required: true,
    },
    {
      name: "role",
      type: "string" as const,
      description: "Optional role to steer approach (e.g., 'researcher', 'code reviewer').",
      required: false,
    },
    {
      name: "instructions",
      type: "string" as const,
      description: "Optional behavioral guidance (e.g., 'Be concise', 'Focus on security issues').",
      required: false,
    },
    {
      name: "tone",
      type: "string" as const,
      description: "Optional tone (e.g., 'professional', 'casual', 'detailed').",
      required: false,
    },
    {
      name: "tools",
      type: "array" as const,
      items: { type: "string" as const },
      description:
        "Optional whitelist of tool names the sub-agent can use. " +
        "When set, only these tools are available — all others are filtered out. " +
        "Example: ['web-search', 'file-read']. Default: all parent tools. " +
        "A name the sub-agent cannot have is reported back in the result, not silently dropped.",
      required: false,
    },
    spawnAccessParameter,
    spawnBackgroundParameter,
    ...(allowedModels !== undefined && allowedModels.length > 0 ? [spawnModelParameter(allowedModels)] : []),
  ],
  returnType: "object" as const,
  category: "custom" as const,
  riskLevel: "medium" as const,
  timeoutMs: resolveSpawnTimeout(options?.timeoutMs, DEFAULT_SPAWN_AGENT_TIMEOUT_MS),
  requiresApproval: false,
  source: "function" as const,
});

/**
 * Create the `spawn-agents` tool definition used when `.withDynamicSubAgents()`
 * is enabled. Dispatches N sub-agents in parallel with a single tool call.
 * The handler is registered by the builder alongside `spawn-agent`.
 *
 * @param options Optional {@link SpawnToolOptions}; `timeoutMs` defaults to
 *   {@link DEFAULT_SPAWN_AGENTS_TIMEOUT_MS}.
 */
export const createSpawnAgentsTool = (
  allowedModels?: readonly string[],
  options?: SpawnToolOptions,
): ToolDefinition => ({
  name: SPAWN_AGENTS_TOOL_NAME,
  description:
    "Dispatch multiple sub-agents in parallel with a single tool call. Each sub-agent " +
    "runs independently and simultaneously — use this when tasks have NO dependencies " +
    "on each other's results. " +
    "\n\nUse `spawn-agent` (singular) instead when: " +
    "(1) spawning exactly one sub-agent, or " +
    "(2) tasks are sequential — task B needs task A's output as input. " +
    "\n\nEach task description must be fully self-contained. Sub-agents start with a " +
    "fresh context window and zero knowledge of your conversation. Include all specific " +
    "values: URLs, IDs, file paths, usernames, dates, phone numbers. Never say 'the repo' " +
    "— say 'github.com/owner/repo'. Never say 'the user' — say 'user@example.com'. " +
    "\n\nSet `failFast: true` for all-or-nothing workflows (e.g., deployment steps). " +
    "Set `maxConcurrency` when tasks call rate-limited APIs (e.g., 3 for GitHub API). " +
    "Set top-level `background: true` to start every task in the background (a task's own " +
    "`background` wins): each returns its id at once; call manage-agents await before you answer.",
  parameters: [
    {
      name: "tasks",
      type: "array" as const,
      items: {
        type: "object" as const,
        properties: {
          ...(allowedModels !== undefined && allowedModels.length > 0
            ? { model: { type: "string", enum: [...allowedModels] } }
            : {}),
          access: { type: "string", enum: ["inherit", "read-only"] },
          background: { type: "boolean", description: SPAWN_BACKGROUND_TEXT },
        },
      },
      description:
        "Array of sub-agent task descriptors to run in parallel. Each element: " +
        "{ task: string (required, fully self-contained), " +
        "name: string (required, kebab-case, e.g. 'commit-summarizer'), " +
        "role?: string (e.g. 'researcher'), " +
        "instructions?: string (behavioral guidance), " +
        "tone?: string (e.g. 'concise'), " +
        (allowedModels !== undefined && allowedModels.length > 0
          ? `model?: string (one of: ${allowedModels.join(", ")} — omit to use your own model), `
          : "") +
        "tools?: string[] (whitelist of tool names — omit for all parent tools; " +
        "a name the sub-agent cannot have is reported back, not silently dropped), " +
        `access?: 'inherit' | 'read-only' (${SPAWN_ACCESS_TEXT}), ` +
        `background?: boolean (${SPAWN_BACKGROUND_TEXT}) }`,
      required: true,
    },
    {
      name: "failFast",
      type: "boolean" as const,
      description:
        "When true: abort all remaining agents on first failure (all-or-nothing). " +
        "When false (default): run all agents to completion and return partial results " +
        "— succeeded agents return output, failed agents return error message.",
      required: false,
      default: false,
    },
    {
      name: "maxConcurrency",
      type: "number" as const,
      description:
        "Maximum number of agents running simultaneously. Default: all tasks run at once. " +
        "Cap this when tasks call rate-limited APIs — e.g., set to 3 for GitHub API tasks.",
      required: false,
    },
    {
      name: "background",
      type: "boolean" as const,
      description:
        "Default for every task that sets no `background` of its own: true starts each child " +
        "in the background (id returned at once; await it with manage-agents before you answer).",
      required: false,
      default: false,
    },
  ],
  returnType: "object" as const,
  category: "custom" as const,
  riskLevel: "medium" as const,
  timeoutMs: resolveSpawnTimeout(options?.timeoutMs, DEFAULT_SPAWN_AGENTS_TIMEOUT_MS),
  requiresApproval: false,
  source: "function" as const,
});

export const createAgentTool = (
  name: string,
  agent: AgentDefinition,
  _execute?: (input: Record<string, unknown>) => Promise<unknown>
): ToolDefinition => {
  const description = agent.description ?? `Agent: ${agent.name}`;

  return {
    name,
    description,
    parameters: deriveInputSchemaFromCapabilities(agent.capabilities),
    returnType: "object",
    category: "custom",
    riskLevel: "medium",
    timeoutMs: 60_000,
    requiresApproval: true,
    source: "function",
  };
};

export const createRemoteAgentTool = (
  name: string,
  _agentCardUrl: string,
  baseUrl: string
): ToolDefinition => {
  return {
    name,
    description: `Remote agent accessed via A2A at ${baseUrl}`,
    parameters: [
      {
        name: "message",
        type: "string" as const,
        description: "Message to send to the remote agent",
        required: true,
      },
      {
        name: "stream",
        type: "boolean" as const,
        description: "Enable streaming responses",
        required: false,
        default: false,
      },
    ],
    returnType: "object",
    category: "custom",
    riskLevel: "high",
    timeoutMs: 120_000,
    requiresApproval: true,
    source: "plugin",
  };
};

export const executeAgentTool = async (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  executeFn: (input: Record<string, unknown>) => Promise<unknown>,
  depth: number = 0
): Promise<unknown> => {
  const maxRecursionDepth = resolveMaxRecursionDepth();
  if (depth >= maxRecursionDepth) {
    throw new ToolExecutionError({
      message: `Maximum agent recursion depth (${maxRecursionDepth}) exceeded`,
      toolName: tool.name,
      input,
    });
  }

  try {
    const result = await executeFn(input);
    return result;
  } catch (error) {
    throw new ToolExecutionError({
      message: errorMessage(error),
      toolName: tool.name,
      input,
    });
  }
};

export interface RemoteAgentClient {
  sendMessage: (params: {
    message: { role: string; content: string };
    agentCardUrl: string;
  }) => Effect.Effect<{ taskId: string }, Error>;
  getTask: (params: { id: string }) => Effect.Effect<{ status: string; result: unknown }, Error>;
}

export interface TaskResult {
  taskId: string;
  status: string;
  result: unknown;
}

export const executeRemoteAgentTool = async (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  client: RemoteAgentClient,
  agentCardUrl: string
): Promise<TaskResult> => {
  const message = input.message as string;

  if (!message) {
    throw new ToolExecutionError({
      message: "Missing required parameter: message",
      toolName: tool.name,
      input,
    });
  }

  const sendResult = await Effect.runPromise(
    client.sendMessage({
      message: {
        role: "user",
        content: message,
      },
      agentCardUrl,
    })
  );

  const task = await Effect.runPromise(
    client.getTask({
      id: sendResult.taskId,
    })
  );

  return {
    taskId: sendResult.taskId,
    status: task.status,
    result: task.result,
  };
};
