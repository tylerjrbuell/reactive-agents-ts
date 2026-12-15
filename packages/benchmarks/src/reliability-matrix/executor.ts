// File: src/reliability-matrix/executor.ts
//
// Executes one (model, task) run against a real agent and reports the observable
// outcome for grading, plus the availability probe that keeps the matrix honest:
// a model that is not reachable is never run, so it can never be scored.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect } from "effect";
import {
  PROVIDER_KEY_ENV,
  isKeyedProvider,
  resolveOllamaEndpoint,
  resolveProviderKey,
  type TestTurn,
} from "@reactive-agents/llm-provider";
import { ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import { withFileRoot } from "@reactive-agents/tools";
import {
  ReliabilityMatrixError,
  type ModelAvailability,
  type ReliabilityModelSpec,
  type ReliabilityTask,
  type TaskExecutionOutcome,
} from "./types.js";

/** Prefix of every isolated workspace this module creates; cleanup refuses any other directory. */
export const WORKSPACE_PREFIX = "ra-rmatrix-ws-";

/** Iteration cap for one run: enough for a chained task, small enough that a looping model fails fast. */
const MAX_ITERATIONS = 10;

/** Options for {@link executeLiveTask}. */
export interface ExecuteLiveTaskOptions {
  /** Wall-clock cap for one run. A run that exceeds it is graded as a failure, not an error. */
  readonly timeoutMs: number;
  /** Scripted turns for the deterministic `test` provider (integration tests only). */
  readonly testScenario?: readonly TestTurn[];
  /** When set, the run's JSONL trace is written here so a run id can be fed to `rax-diagnose`. */
  readonly traceDir?: string;
}

/** Remove a workspace created by this module; ignores `""` and any directory it did not create. */
export const removeWorkspace = (dir: string): void => {
  if (dir === "" || !basename(dir).startsWith(WORKSPACE_PREFIX)) return;
  rmSync(dir, { recursive: true, force: true });
};

const errorText = (e: unknown): string => (typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e));

/**
 * Run one task once on one model and return the outcome for grading.
 *
 * File tools are confined to a throwaway workspace. A timeout is returned as an
 * outcome with `timedOut: true` (a slow model fails the cell); an agent that
 * throws is a {@link ReliabilityMatrixError} (the harness, not the model, failed).
 */
export const executeLiveTask = (
  model: ReliabilityModelSpec,
  task: ReliabilityTask,
  runIndex: number,
  options: ExecuteLiveTaskOptions,
): Effect.Effect<TaskExecutionOutcome, ReliabilityMatrixError> =>
  Effect.tryPromise({
    try: async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), WORKSPACE_PREFIX));
      task.setupWorkspace?.(workspaceDir);
      const keepWorkspace = task.setupWorkspace !== undefined;
      const started = Date.now();
      try {
        const tools = task.makeTools?.() ?? [];
        const builtins = task.builtins ?? [];
        const allowedTools = [
          ...tools.map((t) => t.definition.name),
          ...builtins,
          ...(task.delegation ? ["spawn-agent", "spawn-agents"] : []),
        ];

        let builder = ReactiveAgents.create()
          .withName(`rmatrix-${task.featureId}-${runIndex}`)
          .withProvider(model.provider as ProviderName)
          .withModel(model.model)
          .withReasoning({ defaultStrategy: "reactive" })
          .withMaxIterations(MAX_ITERATIONS);
        if (options.testScenario !== undefined) builder = builder.withTestScenario([...options.testScenario]);
        if (allowedTools.length > 0) {
          builder = builder.withTools({
            ...(tools.length > 0 ? { tools } : {}),
            ...(builtins.length > 0 ? { builtins } : {}),
            allowedTools,
          });
        }
        if (task.delegation) builder = builder.withDynamicSubAgents({ maxIterations: 6 });
        if (task.outputSchema !== undefined) builder = builder.withOutputSchema(task.outputSchema);
        if (options.traceDir !== undefined) {
          mkdirSync(options.traceDir, { recursive: true });
          builder = builder.withTracing({ dir: options.traceDir });
        }

        const agent = await builder.build();
        try {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
          });
          const raced = await Promise.race([withFileRoot(workspaceDir, async () => agent.run(task.prompt)), timeout]);
          if (timer !== undefined) clearTimeout(timer);
          const durationMs = Date.now() - started;
          if (raced === "timeout") {
            return {
              runId: `timeout-${randomUUID()}`,
              output: "",
              toolsCalled: [],
              workspaceDir: keepWorkspace ? workspaceDir : "",
              durationMs,
              tokensUsed: 0,
              timedOut: true,
            } satisfies TaskExecutionOutcome;
          }
          const objectError = raced.objectError;
          return {
            runId: raced.metadata.runId ?? `run-${randomUUID()}`,
            output: String(raced.output ?? ""),
            toolsCalled: (raced.metadata.toolCalls ?? []).map((c) => c.name),
            workspaceDir: keepWorkspace ? workspaceDir : "",
            durationMs,
            tokensUsed: raced.metadata.tokensUsed,
            ...(raced.terminatedBy !== undefined ? { terminatedBy: raced.terminatedBy } : {}),
            ...(raced.object !== undefined ? { structuredObject: raced.object } : {}),
            ...(objectError !== undefined ? { objectError: errorText(objectError) } : {}),
          } satisfies TaskExecutionOutcome;
        } finally {
          await agent.dispose();
        }
      } finally {
        if (!keepWorkspace) removeWorkspace(workspaceDir);
      }
    },
    catch: (e) => new ReliabilityMatrixError({ message: errorText(e) }),
  });

/** Options for {@link checkModelAvailability}; injectable so the probe is testable offline. */
export interface AvailabilityProbe {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: typeof fetch;
}

/**
 * Can this model run right now? Ollama models must be pulled on a reachable
 * server; keyed providers must resolve an API key; the `test` provider is
 * always available. The reason is recorded verbatim on every pending cell.
 */
export const checkModelAvailability = (
  model: ReliabilityModelSpec,
  probe: AvailabilityProbe = {},
): Effect.Effect<ModelAvailability> =>
  Effect.promise(async (): Promise<ModelAvailability> => {
    if (model.provider === "test") return { available: true };
    if (model.provider === "ollama") {
      const endpoint = resolveOllamaEndpoint(undefined, probe.env ?? process.env);
      try {
        const res = await (probe.fetchFn ?? fetch)(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(3_000) });
        if (!res.ok) return { available: false, reason: `Ollama at ${endpoint} answered HTTP ${res.status}` };
        const body = (await res.json()) as { models?: ReadonlyArray<{ name?: string }> };
        const names = (body.models ?? []).map((m) => m.name ?? "");
        const wanted = model.model.includes(":") ? model.model : `${model.model}:latest`;
        return names.includes(wanted)
          ? { available: true }
          : { available: false, reason: `model ${model.model} is not pulled on Ollama at ${endpoint}` };
      } catch {
        return { available: false, reason: `Ollama not reachable at ${endpoint}` };
      }
    }
    if (isKeyedProvider(model.provider)) {
      const resolved = resolveProviderKey(model.provider, probe.env !== undefined ? { env: probe.env } : {});
      return resolved.apiKey !== undefined
        ? { available: true }
        : { available: false, reason: `${PROVIDER_KEY_ENV[model.provider]} not set` };
    }
    return { available: false, reason: `no availability check for provider ${model.provider}` };
  });
