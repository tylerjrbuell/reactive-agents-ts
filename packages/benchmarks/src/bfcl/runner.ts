// File: src/bfcl/runner.ts
//
// Executes a pinned BFCL v4 subset against any ReactiveAgents model provider,
// captures exact tool names and arguments deterministically via wrapped tool
// handlers, grades each task with `gradeBfclTask`, and encodes/decodes/merges
// committed JSON receipts.
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import type { DefinedTool, ToolParameter } from "@reactive-agents/tools";
import { gradeBfclTask, sanitizeToolName } from "./grader.js";
import {
  BFCL_CATEGORIES,
  BFCL_LICENSE,
  BFCL_UPSTREAM_COMMIT,
  BFCL_UPSTREAM_REPO,
  BfclError,
  BfclReceiptSchema,
  type BfclCategory,
  type BfclCategorySummary,
  type BfclFunction,
  type BfclModelReceipt,
  type BfclReceipt,
  type BfclTask,
  type BfclTaskResult,
  type BfclToolCall,
} from "./types.js";

/** Default wall-clock cap for a single BFCL task run. */
export const DEFAULT_BFCL_TIMEOUT_MS = 120_000;

/** Default max reasoning iterations per BFCL task run. */
const DEFAULT_MAX_ITERATIONS = 4;

/** Grace period for an aborted run to unwind before moving on. */
const ABORT_GRACE_MS = 5_000;

const mapBfclType = (raw: unknown): ToolParameter["type"] => {
  switch (raw) {
    case "integer":
    case "float":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
    case "tuple":
      return "array";
    case "dict":
    case "object":
      return "object";
    default:
      return "string";
  }
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * Convert a BFCL v4 function declaration into a ReactiveAgents `DefinedTool`
 * whose handler records the exact call and returns a deterministic JSON ack.
 */
export const bfclFunctionToTool = (
  fn: BfclFunction,
  onCall: (call: BfclToolCall) => void,
): DefinedTool => {
  const safeName = sanitizeToolName(fn.name);
  const requiredSet = new Set(fn.parameters.required ?? []);
  const parameters: ToolParameter[] = Object.entries(fn.parameters.properties).map(
    ([paramName, rawSchema]) => {
      const prop = asRecord(rawSchema);
      const paramType = mapBfclType(prop["type"]);
      const description = typeof prop["description"] === "string" ? prop["description"] : paramName;
      const itemsRaw = prop["items"];
      const items =
        paramType === "array" && typeof itemsRaw === "object" && itemsRaw !== null
          ? { type: mapBfclType(asRecord(itemsRaw)["type"]) }
          : undefined;
      const hasDefault = Object.prototype.hasOwnProperty.call(prop, "default");
      const enumRaw = prop["enum"];
      const enumValues =
        Array.isArray(enumRaw) && enumRaw.every((v) => typeof v === "string")
          ? (enumRaw as string[])
          : undefined;

      return {
        name: paramName,
        type: paramType,
        description,
        required: requiredSet.has(paramName),
        ...(hasDefault ? { default: prop["default"] } : {}),
        ...(items !== undefined ? { items } : {}),
        ...(enumValues !== undefined ? { enum: enumValues } : {}),
      };
    },
  );

  return {
    definition: {
      name: safeName,
      description: fn.description,
      parameters,
      source: "function",
      timeoutMs: 5_000,
      riskLevel: "low",
      requiresApproval: false,
      category: "custom",
    },
    handler: (args: Record<string, unknown>) => {
      onCall({ name: fn.name, arguments: { ...args } });
      return Effect.succeed({
        status: "recorded",
        function: fn.name,
        arguments: args,
      });
    },
  };
};

/** Target model spec for a BFCL run. */
export interface BfclModelSpec {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
}

/** Outcome of executing a single BFCL task before grading. */
export interface BfclExecutionOutcome {
  readonly runId: string;
  readonly actualCalls: readonly BfclToolCall[];
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly timedOut?: boolean;
}

/** Options for {@link executeBfclTask}. */
export interface ExecuteBfclTaskOptions {
  readonly timeoutMs: number;
  readonly maxIterations?: number;
}

/**
 * Execute one BFCL v4 task on one model using `ReactiveAgents.create()`.
 * Captures every tool call directly from the tool handler wrapper.
 */
export const executeBfclTask = (
  model: BfclModelSpec,
  task: BfclTask,
  options: ExecuteBfclTaskOptions,
): Effect.Effect<BfclExecutionOutcome, BfclError> =>
  Effect.tryPromise({
    try: async () => {
      const capturedCalls: BfclToolCall[] = [];
      const tools = task.functions.map((fn) =>
        bfclFunctionToTool(fn, (call) => {
          capturedCalls.push(call);
        }),
      );
      const allowedTools = tools.map((t) => t.definition.name);
      const started = Date.now();

      const agent = await ReactiveAgents.create()
        .withName(`bfcl-${task.id}`)
        .withProvider(model.provider as ProviderName)
        .withModel(model.model)
        .withSystemPrompt(
          "You are a function-calling assistant. Call the appropriate provided tool(s) with exact arguments to answer the user's request. If none of the provided tools can solve the user's request, do NOT call any tool; explain that no suitable tool is available.",
        )
        .withReasoning({ defaultStrategy: "reactive" })
        .withMaxIterations(options.maxIterations ?? DEFAULT_MAX_ITERATIONS)
        .withTools({ tools, allowedTools })
        .build();

      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const controller = new AbortController();
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
        });
        const running = agent.run(task.prompt, { signal: controller.signal });
        const raced = await Promise.race([running, timeout]);
        if (timer !== undefined) clearTimeout(timer);
        const durationMs = Date.now() - started;

        if (raced === "timeout") {
          controller.abort("bfcl timeout");
          const settled = running.then(
            () => undefined,
            () => undefined,
          );
          await Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, ABORT_GRACE_MS))]);
          return {
            runId: `timeout-${randomUUID()}`,
            actualCalls: capturedCalls,
            durationMs,
            tokensUsed: 0,
            timedOut: true,
          };
        }

        return {
          runId: raced.metadata.runId ?? `run-${randomUUID()}`,
          actualCalls: capturedCalls,
          durationMs,
          tokensUsed: raced.metadata.tokensUsed,
        };
      } finally {
        await agent.dispose();
      }
    },
    catch: (e) =>
      new BfclError({
        message: typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e),
      }),
  });

/** Aggregate per-category summaries from individual task results. */
export const summarizeCategories = (
  results: readonly BfclTaskResult[],
  categories: readonly BfclCategory[] = BFCL_CATEGORIES,
): readonly BfclCategorySummary[] =>
  categories.flatMap((category) => {
    const subset = results.filter((r) => r.category === category);
    if (subset.length === 0) return [];
    const passed = subset.filter((r) => r.passed).length;
    return [
      {
        category,
        passed,
        total: subset.length,
        passRate: passed / subset.length,
      },
    ];
  });

/** Options for {@link runBfclSuite}. */
export interface RunBfclSuiteOptions {
  readonly models: readonly BfclModelSpec[];
  readonly tasks: readonly BfclTask[];
  readonly gitSha: string;
  readonly gitDirty?: boolean;
  readonly frameworkVersion: string;
  readonly date: string;
  readonly generatedAt: string;
  readonly executeTask?: (model: BfclModelSpec, task: BfclTask) => Effect.Effect<BfclExecutionOutcome, BfclError>;
  readonly onTask?: (model: BfclModelSpec, result: BfclTaskResult) => void;
}

/** Run the BFCL suite across all requested models and produce a receipt. */
export const runBfclSuite = (options: RunBfclSuiteOptions): Effect.Effect<BfclReceipt, BfclError> =>
  Effect.gen(function* () {
    const execute =
      options.executeTask ?? ((m, t) => executeBfclTask(m, t, { timeoutMs: DEFAULT_BFCL_TIMEOUT_MS }));

    const tasksPerCategory: Record<string, number> = {};
    const presentCategories: BfclCategory[] = [];
    for (const cat of BFCL_CATEGORIES) {
      const count = options.tasks.filter((t) => t.category === cat).length;
      if (count > 0) {
        presentCategories.push(cat);
        tasksPerCategory[cat] = count;
      }
    }

    const modelReceipts: BfclModelReceipt[] = [];
    for (const model of options.models) {
      const results: BfclTaskResult[] = [];
      for (const task of options.tasks) {
        const outcome = yield* execute(model, task);
        const grade = outcome.timedOut
          ? { passed: false, reason: `timed out after ${outcome.durationMs}ms` }
          : gradeBfclTask(task, outcome.actualCalls);
        const taskResult: BfclTaskResult = {
          taskId: task.id,
          category: task.category,
          runId: outcome.runId,
          passed: grade.passed,
          reason: grade.reason,
          durationMs: outcome.durationMs,
          tokensUsed: outcome.tokensUsed,
          ...(outcome.timedOut ? { timedOut: true } : {}),
          actualCalls: [...outcome.actualCalls],
        };
        results.push(taskResult);
        options.onTask?.(model, taskResult);
      }

      const passed = results.filter((r) => r.passed).length;
      const total = results.length;
      const meanDurationMs =
        total > 0 ? Math.round(results.reduce((acc, r) => acc + r.durationMs, 0) / total) : 0;

      modelReceipts.push({
        modelId: model.id,
        provider: model.provider,
        passed,
        total,
        passRate: total > 0 ? passed / total : 0,
        meanDurationMs,
        measuredAt: options.generatedAt,
        gitSha: options.gitSha,
        ...(options.gitDirty !== undefined ? { gitDirty: options.gitDirty } : {}),
        categories: [...summarizeCategories(results, presentCategories)],
        results,
      });
    }

    return {
      schemaVersion: 1,
      generatedAt: options.generatedAt,
      date: options.date,
      gitSha: options.gitSha,
      frameworkVersion: options.frameworkVersion,
      provenance: {
        upstreamRepo: BFCL_UPSTREAM_REPO,
        upstreamCommit: BFCL_UPSTREAM_COMMIT,
        license: BFCL_LICENSE,
        checksumsFile: "packages/benchmarks/src/bfcl/vendor/data-checksums.txt",
        categories: presentCategories,
        tasksPerCategory,
        totalTasks: options.tasks.length,
      },
      models: modelReceipts,
    };
  });

const decodeReceiptUnknown = Schema.decodeUnknownEither(BfclReceiptSchema);

/** Decode and validate a persisted BFCL receipt JSON string. */
export const decodeBfclReceipt = (text: string): Effect.Effect<BfclReceipt, BfclError> =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (e) => new BfclError({ message: `invalid BFCL receipt JSON: ${String(e)}` }),
    });
    const decoded = decodeReceiptUnknown(parsed);
    if (decoded._tag === "Left") {
      return yield* Effect.fail(new BfclError({ message: `BFCL receipt schema mismatch: ${decoded.left.message}` }));
    }
    return decoded.right;
  });

/** Encode a BFCL receipt to pretty-printed JSON with trailing newline. */
export const encodeBfclReceipt = (receipt: BfclReceipt): Effect.Effect<string, BfclError> =>
  Effect.try({
    try: () => `${JSON.stringify(receipt, null, 2)}\n`,
    catch: (e) => new BfclError({ message: `could not encode BFCL receipt: ${String(e)}` }),
  });

/** Merge a newly executed receipt into an existing receipt, replacing only matching `modelId`s. */
export const mergeBfclReceipts = (existing: BfclReceipt, fresh: BfclReceipt): BfclReceipt => {
  const byId = new Map<string, BfclModelReceipt>();
  for (const m of existing.models) byId.set(m.modelId, m);
  for (const m of fresh.models) byId.set(m.modelId, m);
  return {
    ...fresh,
    models: Array.from(byId.values()),
  };
};
