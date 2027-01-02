/**
 * ReactiveAgent instantiation block for buildEffect (W26-B step 4).
 *
 * Wraps the fully-composed runtime layer in a ManagedRuntime so all facade
 * calls share the same scope + service instances, then constructs the public
 * ReactiveAgent with the 19-arg constructor.
 *
 * Extracted from builder.ts:2258-2317.
 */
import { Effect, Layer, ManagedRuntime } from "effect";
import { ReactiveAgent } from "../../reactive-agent.js";
import type { DurableResumeConfig } from "../../agent/run-durable.js";
import { bindGatewayOptions } from "../../agent/gateway-runner.js";
import type { ExecutionContext } from "../../types.js";
import type { StreamDensity } from "../../stream-types.js";
import type { ExecuteStreamFn } from "../../engine/execute-stream.js";
import type { ChannelsConfig } from "../../channels-config.js";
import type { RuntimeErrors } from "../../errors.js";
import { BackgroundWorkLive } from "@reactive-agents/core";
import type {
  Task,
  TaskResult,
  TaskError,
} from "@reactive-agents/core";
import type { GatewayOptions, ModelRoutingOptions, OutputSchemaOptions } from "../types.js";
import type { ParentExecutionContextSnapshot } from "./parent-context.js";
import type { SchemaContract } from "@reactive-agents/reasoning";

type EngineLike = {
  execute: (task: Task) => Effect.Effect<TaskResult, RuntimeErrors | TaskError>;
  executeStream: ExecuteStreamFn;
  cancel: (taskId: string) => Effect.Effect<void, RuntimeErrors>;
  getContext: (taskId: string) => Effect.Effect<ExecutionContext | null, never>;
};

export interface AgentInstantiationDeps {
  readonly engine: EngineLike;
  readonly fullRuntime: Layer.Layer<unknown, unknown, unknown>;
  readonly agentId: string;
  /**
   * Display name set via `.withName()` — distinct from `agentId`, which
   * embeds a `${name}-${Date.now()}` timestamp prefix. Forwarded so
   * `ReactiveAgent.serveA2A()` can build a real Agent Card name instead of
   * deriving one from the timestamped `agentId`.
   */
  readonly name?: string;
  /**
   * Mutable scratchpad store for sub-agent forwarded entries (from `.withAgentTool()`).
   * The builder owns this map; `parentScratchpadWriter` writes sub-agent entries
   * into it during execution. After the run, entries appear on `AgentResult.scratchpad`
   * keyed `sub:<agentName>:<key>`.
   */
  readonly scratchpad: Map<string, string>;
  /**
   * Default port for `ReactiveAgent.serveA2A()`, sourced from `.withA2A({port})`.
   * `.withA2A()` no longer builds a layer (the old wiring never bound a real
   * port or reached the agent) — it now only carries this default.
   */
  readonly a2aDefaultPort?: number;
  /** Default base path for `ReactiveAgent.serveA2A()`, sourced from `.withA2A({basePath})`. */
  readonly a2aDefaultBasePath?: string;
  /** Wave 7.1 auto-shadow marker (builder sets it when it auto-enables judgment). */
  readonly judgmentAutoShadow?: boolean;
  readonly mcpServerNames: readonly string[];
  readonly gatewayOptions?: GatewayOptions;
  readonly streamDensity?: StreamDensity;
  readonly hasParentCallbacks: boolean;
  readonly parentCtxRef: { current: ParentExecutionContextSnapshot | null };
  readonly errorHandler?: (
    error: RuntimeErrors | Error,
    context: {
      taskId: string;
      phase: string;
      iteration: number;
      lastStep?: string;
    },
  ) => void;
  readonly sessionPersist: boolean;
  readonly sessionMaxAgeDays?: number;
  readonly ragStore?: import("@reactive-agents/tools").RagMemoryStore;
  readonly channelsConfig?: ChannelsConfig;
  readonly capabilities: {
    minIterations?: number;
    taskContext?: Record<string, string>;
    systemPrompt?: string;
    verificationStep?: { mode: "reflect"; prompt?: string };
    outputValidator?: (output: string) => { valid: boolean; feedback?: string };
    outputValidatorOptions?: { maxRetries?: number };
    customTermination?: (state: { output: string }) => boolean;
    modelRouting?: ModelRoutingOptions;
    /**
     * Optional per-agent override for `agent.chat()`'s tool-need detection,
     * set via `.withToolIntent()`. When present, `chat()` uses this instead of
     * the capability default (still overridable per-call via `ChatOptions.useTools`).
     */
    toolIntentClassifier?: (message: string) => boolean;
    /**
     * Whether the built agent has any tool that does work (see `hasCapabilityTools`).
     * The default `chat()` routing: true takes the tool loop, false stays direct.
     */
    hasCapabilityTools?: boolean;
  };
  /**
   * Durable resume context (Phase C). Present only when `.withDurableRuns()`
   * was called: the resolved checkpoint `dir` and the agent-identity
   * `configHash` (via `durableConfigHash`), so `agent.resume(runId)` can open
   * the RunStore and guard against a config drift.
   */
  readonly durableResume?: DurableResumeConfig;
  /** Opt-in typed structured output config from `.withOutputSchema()`. Absent = off. */
  readonly outputSchemaConfig?: { readonly contract: SchemaContract<unknown>; readonly options: OutputSchemaOptions };
  /**
   * Whether the agent has at least one tool registered (`.withTools()` or `.withDocuments()` called).
   * Forwarded to `ReactiveAgent` so the structured-output router can prefer the grounded path
   * when tools are present (tool results need structured assembly, not prose extraction).
   */
  readonly enableTools: boolean;
  /**
   * Plain-object runtime config snapshot (thinking, thinkingOptions, provider, etc.)
   * Exposed on `ReactiveAgent.config` for tests + diagnostics.
   */
  readonly runtimeConfig?: Record<string, unknown>;
  /**
   * Mutable `kernelMetaTools` reference (read per-run, not a build-time
   * snapshot). Forwarded so `ReactiveAgent.ingest()` can flip `find` on and
   * backfill `staticBriefInfo.indexedDocuments` at runtime the same way
   * `.withDocuments()` does at build time (`builder/build-effect/rag-ingestion.ts`,
   * `runtime-construction.ts`).
   */
  readonly kernelMetaTools?: {
    find?: boolean;
    staticBriefInfo?: {
      indexedDocuments: Array<{ source: string; chunkCount: number; format: string }>;
    };
  };
}

/**
 * Construct the ManagedRuntime + ReactiveAgent.
 *
 * The `Layer<any, never, never>` cast collapses three boundary facts the
 * `unknown` triple hides:
 *   • RIn = never — every dynamically-merged sub-layer in createRuntime has
 *     had its requirements satisfied internally (see runtime.ts), so the
 *     composed layer has no unprovided deps.
 *   • E   = never — layer construction is total at this point; init failures
 *     throw, not flow through E.
 *   • ROut = any — the materialised service union is opaque (15+ conditional
 *     optional services). ReactiveAgent narrows it to `ManagedRuntime<ReactiveAgentRuntimeR, never>`
 *     at the class boundary and resolves services on-demand via `runFacadeEffect`.
 * This single cast replaces the 6× `Layer<any, any>` casts that previously
 * papered over the same boundary mismatch.
 *
 * The `BackgroundWork` registry (GH #382: work a run starts but does not
 * wait for, such as a moderate run's memory flush) is built last, on top of
 * every other layer, so it is released FIRST: its close-time join runs while
 * memory is still open, and its timeout event reaches the agent's EventBus.
 */
export const instantiateAgent = (deps: AgentInstantiationDeps): ReactiveAgent => {
  const parkedChildrenCleanupLayer =
    deps.durableResume?.activeRuns !== undefined
      ? Layer.scopedDiscard(
          Effect.acquireRelease(Effect.void, () =>
            Effect.promise(() => deps.durableResume!.activeRuns!.closeAllChildren()),
          ),
        )
      : Layer.empty;
  const runtimeWithCleanup = Layer.merge(
    BackgroundWorkLive.pipe(
      Layer.provideMerge(deps.fullRuntime as unknown as Layer.Layer<any, never, never>),
    ),
    parkedChildrenCleanupLayer,
  );
  const managedRuntime = ManagedRuntime.make(runtimeWithCleanup);

  const taskDescriptionSetter = deps.hasParentCallbacks
    ? (desc: string) => {
        if (deps.parentCtxRef.current) {
          deps.parentCtxRef.current.taskDescription = desc;
        } else {
          deps.parentCtxRef.current = { toolResults: [], taskDescription: desc };
        }
      }
    : undefined;

  const agent = new ReactiveAgent(
    deps.engine,
    deps.agentId,
    managedRuntime,
    deps.mcpServerNames,
    !!deps.gatewayOptions,
    deps.gatewayOptions?.heartbeat?.intervalMs,
    !!deps.gatewayOptions?.heartbeat?.instruction,
    deps.gatewayOptions?.persistMemoryAcrossRuns === true,
    deps.streamDensity,
    taskDescriptionSetter,
    deps.errorHandler,
    deps.sessionPersist,
    deps.sessionMaxAgeDays,
    deps.ragStore,
    deps.channelsConfig,
    deps.capabilities,
    deps.durableResume,
    deps.outputSchemaConfig,
    deps.enableTools,
    deps.runtimeConfig ?? {},
    deps.kernelMetaTools,
    deps.scratchpad,
    deps.name,
    deps.a2aDefaultPort,
    deps.a2aDefaultBasePath,
    deps.judgmentAutoShadow ?? false,
  );
  if (deps.gatewayOptions) bindGatewayOptions(agent, deps.gatewayOptions);
  return agent;
};
