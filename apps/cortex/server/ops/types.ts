/**
 * Core types, error model, dependency container, and helpers for the unified
 * `CortexOp` control-plane registry (`apps/cortex/server/ops/`).
 *
 * Every Cortex operation is declared once with Effect Schemas, a ToolEffect-aligned
 * `effect` classification (`"read" | "write" | "destructive"`), a plain-prose summary
 * (no TypeScript/JSON braces), and an Effect handler delegating directly to Cortex's
 * shared services.
 */
import type { ToolEffect } from "@reactive-agents/tools";
import { Data, Effect, Layer, Schema } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import type { BotInboxOptions } from "../services/bot-inbox.js";
import type { McpServerTester } from "../services/mcp-server-test.js";
import type { MemoryInspector } from "../services/memory-inspector.js";
import type { ModelCalibrationReader } from "../services/model-calibration.js";
import type { OllamaEndpointStore } from "../services/ollama-cloud.js";
import type { ProviderKeyStore } from "../services/provider-key-store.js";
import {
  emitResourceChanged,
  type CortexResourceName,
  type ResourceChangeEmitter,
} from "../services/resource-events.js";
import type { RunCauseReader } from "../services/run-cause.js";
import type { RunEventSink } from "../services/structured-output-event.js";
import type { RunFactsReader } from "../services/run-facts-reader.js";
import type { CortexRunnerService } from "../services/runner-service.js";
import type { CortexStoreService } from "../services/store-service.js";
import type { CortexOpOfferStore } from "./offer-store.js";

/** Canonical tool name exposed to chat models for the unified `cortex` tool. */
export const CORTEX_TOOL_NAME = "cortex";

/** Canonical bundled skill name documenting the unified `cortex` tool. */
export const CORTEX_SKILL_NAME = "cortex";

/** Canonical control-plane nouns for `CortexOp` IDs (`${Noun}.${Verb}`). */
export const CORTEX_OP_NOUNS = [
  "status",
  "runs",
  "inbox",
  "autonomic",
  "reflex",
  "worker",
  "team",
  "peer",
  "memory",
  "mcp",
  "skills",
  "lab",
  "eval",
  "settings",
  "trust",
] as const;

/** Union of canonical `CortexOp` nouns. */
export type CortexOpNoun = (typeof CORTEX_OP_NOUNS)[number];

/**
 * Effect classification for a `CortexOp`, aligned with `@reactive-agents/tools` `ToolEffect`
 * (excluding `"unknown"` since every registered Cortex operation declares its exact effect).
 */
export type CortexOpEffect = Exclude<ToolEffect, "unknown">;

/** Typed error returned by `CortexOp.run` handlers. */
export class CortexOpError extends Data.TaggedError("CortexOpError")<{
  readonly message: string;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  /** When true, MCP transports should surface this error as JSON-RPC INVALID_PARAMS. */
  readonly protocolInvalidParams?: boolean;
}> {}

/** Living agent skill evolution mode. */
export type OpSkillEvolutionMode = "auto" | "suggest" | "locked";

/** Shared Cortex service dependencies injected into `CortexOp.run`. */
export interface CortexOpDeps {
  readonly db: CortexDb;
  readonly gateway: AutonomicsGateway;
  readonly storeLayer: Layer.Layer<CortexStoreService>;
  readonly runnerLayer: Layer.Layer<CortexRunnerService>;
  readonly runCauseReader: RunCauseReader;
  readonly runFactsReader?: RunFactsReader;
  readonly inboxOpts: BotInboxOptions;
  readonly providerKeys: ProviderKeyStore;
  readonly ollamaEndpoint: OllamaEndpointStore;
  readonly version?: string;
  /** Optional resource-mutation hook for live UI / test observation alongside `emitResourceChanged`. */
  readonly onMutated?: ResourceChangeEmitter;
  /** Optional memory inspector for `memory.*` ops. */
  readonly memoryInspector?: MemoryInspector;
  /** Optional MCP server connectivity tester for `mcp.test`. */
  readonly testMcpServer?: McpServerTester;
  /** Optional callback returning currently connected MCP server names. */
  readonly getConnectedMcpServerNames?: () => ReadonlySet<string>;
  /** Optional callback stopping a running gateway agent process when deleted from Lab. */
  readonly stopAgentProcess?: (agentId: string) => void;
  /** Optional callback notifying listeners that a Lab/gateway agent was removed. */
  readonly agentRemoved?: (agentId: string) => void;
  /** Optional callback updating a living agent skill's evolution mode. */
  readonly setAgentSkillMode?: (
    agentId: string,
    skillName: string,
    mode: OpSkillEvolutionMode,
  ) => Promise<
    | { readonly ok: true; readonly agentId: string; readonly name: string; readonly mode: OpSkillEvolutionMode }
    | { readonly ok: false; readonly error: string }
  >;
  /** Optional callback launching a graded run for an eval case. */
  readonly runEvalCase?: (
    caseId: string,
    overrides?: {
      readonly provider?: string;
      readonly model?: string;
      readonly strategy?: string;
      readonly maxIterations?: number;
    },
  ) => Promise<{ readonly ok: true; readonly batchId: string } | { readonly ok: false; readonly error: string }>;
  /** Optional model calibration reader for `settings.calibration`. */
  readonly calibrationReader?: ModelCalibrationReader;
  /** Optional interactive Offer Card store shared across HTTP `/api/ops` and in-chat `cortex` tool. */
  readonly offerStore?: CortexOpOfferStore;
  /** Optional ingest sink so delegated peer runs launched via `team.delegate` persist their events. */
  readonly ingest?: RunEventSink;
  /**
   * The Bot that is calling: its Home Chat, a chat of one of its workers (which speaks as the parent
   * Bot), its autonomous run, or an ops API request with such a run's token. Set per call site from
   * server state only, never from model or request input. Unset for a general chat, the UI, operator
   * tokens and non-Bot runs.
   */
  readonly callerBotId?: string;
}

/** Single typed Cortex control-plane operation definition. */
export interface CortexOp<I, O> {
  /** Canonical `${Noun}.${Verb}` identifier. */
  readonly id: string;
  /** Crisp single-line plain-prose summary (never contains TypeScript/JSON braces). */
  readonly summary: string;
  /** Effect classification aligned with `@reactive-agents/tools` `ToolEffect`. */
  readonly effect: CortexOpEffect;
  /** Effect Schema for operation input (projected to JSON Schema for MCP/CLI/chat). */
  readonly input: Schema.Schema<I>;
  /** Effect Schema for operation output. */
  readonly output: Schema.Schema<O>;
  /** Optional backward-compatible `cortex_*` MCP tool name when exposed via External MCP. */
  readonly mcpName?: string;
  /** Optional display title for MCP tool projections. */
  readonly mcpTitle?: string;
  /** When true, this op may be proposed as an interactive Offer Card via `--offer` / `offer: true`. */
  readonly offerable?: boolean;
  /**
   * When true, this non-read op (such as audited peer messaging) is advertised and permitted
   * under `read-only` posture without widening unrelated write or destructive ops.
   */
  readonly allowInReadOnly?: boolean;
  /** Input field naming the acting Bot; filled from `CortexOpDeps.callerBotId` when omitted. */
  readonly callerBotField?: string;
  /**
   * Optional semantic validation invoked at BOTH `offer: true` and execute time.
   * Return a single-line human-readable error string when invalid, or `undefined` when valid.
   */
  readonly validate?: (input: I) => string | undefined;
  /** Pure Effect handler delegating to shared Cortex services. */
  readonly run: (deps: CortexOpDeps, input: I) => Effect.Effect<O, CortexOpError>;
}

/** Type-erased `CortexOp` entry stored in registry collections. */
export type AnyCortexOp = CortexOp<unknown, unknown>;

/** Define a typed `CortexOp` and widen it cleanly for registry storage without `any`. */
export function defineCortexOp<I, O>(op: CortexOp<I, O>): AnyCortexOp {
  return {
    id: op.id,
    summary: op.summary,
    effect: op.effect,
    input: op.input as Schema.Schema<unknown>,
    output: op.output as Schema.Schema<unknown>,
    ...(op.mcpName !== undefined ? { mcpName: op.mcpName } : {}),
    ...(op.mcpTitle !== undefined ? { mcpTitle: op.mcpTitle } : {}),
    ...(op.offerable === true ? { offerable: true } : {}),
    ...(op.allowInReadOnly === true ? { allowInReadOnly: true } : {}),
    ...(op.callerBotField !== undefined ? { callerBotField: op.callerBotField } : {}),
    ...(op.validate !== undefined ? { validate: (rawInput: unknown) => op.validate!(rawInput as I) } : {}),
    run: (deps, rawInput) => op.run(deps, rawInput as I),
  };
}

/** Notify both the process-wide `cortex.resource.changed` emitter and optional `deps.onMutated`. */
export function notifyMutated(
  deps: CortexOpDeps,
  resource: CortexResourceName,
  action?: string,
  id?: string,
): void {
  emitResourceChanged(resource, action, id);
  if (deps.onMutated) {
    deps.onMutated(resource, action, id);
  }
}

/** Standard empty input schema for parameterless operations. */
export const EmptyInputSchema = Schema.Struct({});

/** Generic JSON-object schema for opaque/dynamic payload records. */
export const UnknownRecordSchema = Schema.Record({
  key: Schema.String,
  value: Schema.Unknown,
});

/** Helper for optional annotated string fields. */
export const optStr = (description: string) =>
  Schema.optional(Schema.String.annotations({ description }));

/** Helper for optional annotated number fields. */
export const optNum = (description: string) =>
  Schema.optional(Schema.Number.annotations({ description }));

/** Helper for optional annotated boolean fields. */
export const optBool = (description: string) =>
  Schema.optional(Schema.Boolean.annotations({ description }));

/** Helper for optional annotated record/object fields. */
export const optObj = (description: string) =>
  Schema.optional(UnknownRecordSchema.annotations({ description }));

/** Validate and trim a required non-empty string field inside an op handler. */
export function requireTrimmed(
  value: string | undefined,
  field: string,
): Effect.Effect<string, CortexOpError> {
  if (typeof value !== "string" || value.trim() === "") {
    return Effect.fail(
      new CortexOpError({
        message: `Missing or invalid "${field}" (expected non-empty string).`,
        code: "invalid-params",
        protocolInvalidParams: true,
      }),
    );
  }
  return Effect.succeed(value.trim());
}

/** Validate an optional positive integer and clamp it to `max`. */
export function clampPositiveInt(
  value: number | undefined,
  field: string,
  max: number,
): Effect.Effect<number | undefined, CortexOpError> {
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return Effect.fail(
      new CortexOpError({
        message: `Invalid "${field}" (expected positive number).`,
        code: "invalid-params",
        protocolInvalidParams: true,
      }),
    );
  }
  return Effect.succeed(Math.min(Math.floor(value), max));
}

/** Format an unknown error cleanly as a string message. */
export function opErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const m = (err as { readonly message?: unknown }).message;
    if (typeof m === "string" && m.trim() !== "") return m;
  }
  return String(err);
}
