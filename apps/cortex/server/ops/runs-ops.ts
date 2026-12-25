/**
 * `status.*` and `runs.*` Cortex operations.
 * Delegates directly to `CortexStoreService`, `CortexRunnerService`, `run-cause`,
 * `run-facts-reader`, and `db/queries.ts`.
 */
import { Effect, Option, Schema } from "effect";
import { listMcpServers } from "../db/mcp-queries.js";
import { deleteRun, getGatewayAgents, getRecentRuns } from "../db/queries.js";
import { effectiveApprovalPolicy } from "../services/approval-policy.js";
import { blockedAsValue } from "../services/budget-gate.js";
import { savedRunDefaults, withRunDefaults } from "../services/run-defaults.js";
import { effectiveDurableRuns } from "../services/durable-default.js";
import { runControlAck } from "../services/run-control-ack.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { CortexStoreService } from "../services/store-service.js";
import { strategyConflictBodyOf } from "../services/strategy-conflict-guard.js";
import { checkWorkspaceDir } from "../services/workspace-dir.js";
import type { RunId } from "../types.js";
import {
  CortexOpError,
  EmptyInputSchema,
  UnknownRecordSchema,
  clampPositiveInt,
  defineCortexOp,
  notifyMutated,
  opErrorMessage,
  optNum,
  optObj,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

function parseEventPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const ListRunsInput = Schema.Struct({
  limit: optNum("Max runs to return (default 50, max 200)."),
});

const GetRunInput = Schema.Struct({
  runId: Schema.String.annotations({ description: "Run ID." }),
  eventLimit: optNum("Max events to return (default 100, max 500)."),
});

const AssessRunInput = Schema.Struct({
  runId: optStr("Optional run ID to diagnose; when omitted, returns aggregate fleet run facts."),
  windowMs: optNum("Optional lookback window in milliseconds for fleet facts."),
  limit: optNum("Max runs to analyse for fleet facts (default 50, max 200)."),
});

const StartRunInput = Schema.Struct({
  prompt: Schema.String.annotations({ description: "Task prompt for the run." }),
  provider: optStr("Optional LLM provider."),
  model: optStr("Optional model name."),
  agentName: optStr("Optional display name."),
  strategy: optStr("Optional reasoning strategy."),
  maxIterations: optNum("Optional max iterations."),
  systemPrompt: optStr("Optional system prompt."),
  tools: Schema.optional(
    Schema.Array(Schema.String).annotations({ description: "Optional tool allowlist." }),
  ),
  workspace: optStr("Optional working directory path."),
  budget: optObj("Optional per-run token and cost budget cap."),
  approvalPolicy: optObj("Optional approval policy override."),
  durableRuns: optObj("Optional durable execution settings."),
  toolPosture: Schema.optional(
    Schema.Literal("read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit").annotations({
      description: "Optional tool posture: read-only, require-approval, edits-only, auto, answer-for-me, or explicit. Omitted: no posture policy.",
    }),
  ),
  budgetOverrideToken: optStr("Optional single-use budget override token."),
});

const StopRunInput = Schema.Struct({
  runId: Schema.String.annotations({ description: "Run ID to stop." }),
});

const DeleteRunInput = Schema.Struct({
  runId: Schema.String.annotations({ description: "Run ID to delete permanently." }),
});

/** All `status.*` and `runs.*` operations. */
export const RUNS_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "status.get",
    summary: "Get Cortex server health and resource counts across runs, bots, MCP servers, and Lab agents.",
    effect: "read",
    input: EmptyInputSchema,
    output: UnknownRecordSchema,
    run: (deps) =>
      Effect.gen(function* () {
        const activeRuns = yield* CortexRunnerService.pipe(
          Effect.flatMap((r) => r.getActive()),
          Effect.provide(deps.runnerLayer),
          Effect.catchAll(() => Effect.succeed(new Map())),
        );
        const recentRuns = yield* Effect.sync(() => getRecentRuns(deps.db, 50));
        const agents = yield* Effect.sync(() => getGatewayAgents(deps.db));
        const mcpServers = yield* Effect.sync(() => listMcpServers(deps.db));
        return {
          ok: true,
          version: deps.version ?? "0.22.0",
          counts: {
            activeRuns: activeRuns.size,
            recentRuns: recentRuns.length,
            agents: agents.length,
            mcpServers: mcpServers.length,
          },
        };
      }),
  }),

  defineCortexOp({
    id: "runs.list",
    mcpName: "cortex_list_runs",
    mcpTitle: "List Cortex Runs",
    summary: "List recent agent runs recorded in Cortex.",
    effect: "read",
    input: ListRunsInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const limit = (yield* clampPositiveInt(input.limit, "limit", 200)) ?? 50;
        const runs = yield* CortexStoreService.pipe(
          Effect.flatMap((s) => s.getRecentRuns(limit)),
          Effect.provide(deps.storeLayer),
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
        );
        return { runs };
      }),
  }),

  defineCortexOp({
    id: "runs.get",
    mcpName: "cortex_get_run",
    mcpTitle: "Get Cortex Run",
    summary: "Get details, bounded events, and cause diagnosis for a single run ID.",
    effect: "read",
    input: GetRunInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const runId = yield* requireTrimmed(input.runId, "runId");
        const eventLimit = (yield* clampPositiveInt(input.eventLimit, "eventLimit", 500)) ?? 100;
        const detailOpt = yield* CortexStoreService.pipe(
          Effect.flatMap((s) => s.getRunDetail(runId)),
          Effect.provide(deps.storeLayer),
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
        );
        if (Option.isNone(detailOpt)) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Run "${runId}" not found.`, code: "not-found" }),
          );
        }
        const rawEvents = yield* CortexStoreService.pipe(
          Effect.flatMap((s) => s.getRunEvents(runId)),
          Effect.provide(deps.storeLayer),
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
        );
        const assessment = yield* deps.runCauseReader.causeOf(runId).pipe(
          Effect.catchAll(() => Effect.succeed({ available: false as const, reason: "no-trace" as const })),
        );
        const events = rawEvents.slice(0, eventLimit).map((ev) => ({
          ts: ev.ts,
          type: ev.type,
          payload: parseEventPayload(ev.payload),
        }));
        return {
          run: detailOpt.value,
          events,
          eventsTruncated: rawEvents.length > eventLimit,
          assessment,
        };
      }),
  }),

  defineCortexOp({
    id: "runs.assess",
    mcpName: "cortex_get_run_assessment",
    mcpTitle: "Get Run Assessment",
    summary: "Get the failure cause assessment for a specific runId, or recent fleet run facts when omitted.",
    effect: "read",
    input: AssessRunInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const runId = input.runId?.trim() || undefined;
        if (runId !== undefined) {
          const assessment = yield* deps.runCauseReader.causeOf(runId).pipe(
            Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
          );
          return { runId, assessment };
        }
        if (!deps.runFactsReader) {
          return yield* Effect.fail(
            new CortexOpError({ message: "Provide runId to assess a specific run.", code: "missing-run-id" }),
          );
        }
        const limit = (yield* clampPositiveInt(input.limit, "limit", 200)) ?? 50;
        const windowMs = yield* clampPositiveInt(input.windowMs, "windowMs", 365 * 24 * 60 * 60 * 1000);
        return yield* deps.runFactsReader
          .read({ limit, budgetMs: 3_000, ...(windowMs !== undefined ? { windowMs } : {}) })
          .pipe(
            Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
          );
      }),
  }),

  defineCortexOp({
    id: "runs.start",
    mcpName: "cortex_start_run",
    mcpTitle: "Start Cortex Run",
    summary: "Start a new Cortex agent run while preserving budget gates and approval policies.",
    effect: "write",
    offerable: true,
    input: StartRunInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const prompt = yield* requireTrimmed(input.prompt, "prompt");
        const workspaceRaw = input.workspace?.trim() || undefined;
        const ws = workspaceRaw ? checkWorkspaceDir(workspaceRaw) : undefined;
        if (ws && !ws.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: ws.error, code: "invalid-workspace" }),
          );
        }
        const strategy = input.strategy?.trim() || undefined;
        const approvalPolicyInput = input.approvalPolicy;
        const tools = Array.isArray(input.tools)
          ? input.tools.filter((item): item is string => typeof item === "string" && item.trim() !== "")
          : undefined;
        const conflict = strategyConflictBodyOf({
          ...(strategy ? { strategy } : {}),
          ...(tools && tools.length > 0 ? { tools } : {}),
          ...(approvalPolicyInput ? { approvalPolicy: approvalPolicyInput } : {}),
        });
        if (conflict) {
          const conflictRec: Record<string, unknown> = { ...conflict };
          return yield* Effect.fail(
            new CortexOpError({
              message: typeof conflictRec.error === "string" ? conflictRec.error : "Strategy approval conflict",
              code: typeof conflictRec.code === "string" ? conflictRec.code : "strategy-approval-conflict",
              details: conflictRec,
            }),
          );
        }
        const approvalPolicy = effectiveApprovalPolicy({
          ...(approvalPolicyInput ? { approvalPolicy: approvalPolicyInput } : {}),
        });
        const durableRuns = effectiveDurableRuns({
          ...(input.durableRuns ? { durableRuns: input.durableRuns } : {}),
        });
        const maxIterations = yield* clampPositiveInt(input.maxIterations, "maxIterations", 100);
        const budgetRaw = input.budget;
        const tokenLimit =
          typeof budgetRaw?.tokenLimit === "number" && budgetRaw.tokenLimit > 0
            ? budgetRaw.tokenLimit
            : undefined;
        const costLimit =
          typeof budgetRaw?.costLimit === "number" && budgetRaw.costLimit > 0
            ? budgetRaw.costLimit
            : undefined;
        const budget =
          tokenLimit !== undefined || costLimit !== undefined
            ? {
                ...(tokenLimit !== undefined ? { tokenLimit } : {}),
                ...(costLimit !== undefined ? { costLimit } : {}),
              }
            : undefined;
        const launch: LaunchParams = withRunDefaults({
          prompt,
          ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
          ...(input.agentName?.trim() ? { agentName: input.agentName.trim() } : {}),
          ...(strategy ? { strategy } : {}),
          ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt.trim() } : {}),
          ...(maxIterations !== undefined ? { maxIterations } : {}),
          ...(tools && tools.length > 0 ? { tools } : {}),
          ...(ws?.ok ? { workspace: ws.path } : {}),
          ...(budget ? { budget } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}),
          ...(durableRuns ? { durableRuns } : {}),
          ...(input.toolPosture ? { toolPosture: input.toolPosture } : {}),
          ...(input.budgetOverrideToken?.trim() ? { budgetOverrideToken: input.budgetOverrideToken.trim() } : {}),
        }, (request) => savedRunDefaults(deps.db, request));
        const out = yield* CortexRunnerService.pipe(
          Effect.flatMap((r) => blockedAsValue(r.start(launch))),
          Effect.provide(deps.runnerLayer),
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
        );
        if ("budgetBlocked" in out) {
          return yield* Effect.fail(
            new CortexOpError({
              message: "Budget limit reached",
              code: "budget-blocked",
              details: { budgetBlocked: out.budgetBlocked },
            }),
          );
        }
        notifyMutated(deps, "runs", "start", out.runId);
        return out;
      }),
  }),

  defineCortexOp({
    id: "runs.stop",
    mcpName: "cortex_stop_run",
    mcpTitle: "Stop Cortex Run",
    summary: "Stop an active run by ID.",
    effect: "write",
    input: StopRunInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const runId = yield* requireTrimmed(input.runId, "runId");
        const ack = yield* Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          const live = (yield* runner.getActive()).has(runId);
          const outcome = yield* runner.stop(runId as RunId);
          notifyMutated(deps, "runs", "stop", runId);
          return runControlAck("stop", runId, live, outcome, Date.now());
        }).pipe(
          Effect.provide(deps.runnerLayer),
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" })),
        );
        return ack;
      }),
  }),

  defineCortexOp({
    id: "runs.delete",
    summary: "Permanently delete a recorded run and its stored events by ID.",
    effect: "destructive",
    input: DeleteRunInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const runId = yield* requireTrimmed(input.runId, "runId");
        const deleted = yield* Effect.sync(() => deleteRun(deps.db, runId));
        if (!deleted) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Run "${runId}" not found.`, code: "not-found" }),
          );
        }
        notifyMutated(deps, "runs", "delete", runId);
        return { deleted: true, runId };
      }),
  }),
];
