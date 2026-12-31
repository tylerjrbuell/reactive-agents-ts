import { Elysia, t, type Static } from "elysia";
import { Effect, Layer, Option } from "effect";
import { CortexStoreService } from "../services/store-service.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { CortexConflictError, CortexError, CortexNotFoundError } from "../errors.js";
import { makeRunCompareReader, type RunCompareReader } from "../services/run-compare.js";
import {
  parseAgentToolEntries,
  parseCortexShellOptions,
  parseCortexSkillsConfig,
  parseDocumentSpecs,
} from "../services/cortex-agent-config.js";
import { parseCortexJudgmentConfig } from "../services/cortex-judgment.js";
import { parseVariableDefs } from "../services/resolve-template.js";
import type { RunId } from "../types.js";
import { readRunTraceFile, traceDirs } from "../services/run-trace-file.js";
import { readTraceOnlyRun } from "../services/trace-only-run.js";
import { makeRunCauseReader, type RunCauseReader } from "../services/run-cause.js";
import { parseToolPosture } from "../services/tool-posture.js";
import { checkWorkspaceDir } from "../services/workspace-dir.js";
import { parseCortexAdditionalRoots } from "../services/cortex-additional-roots.js";
import { checkInteractionAnswer, questionsOfPending } from "../services/interaction-answers.js";
import { AgentConfigBodyFields } from "./agent-config-body.js";
import { strategyConflictBodyOf } from "../services/strategy-conflict-guard.js";
import { effectiveApprovalPolicy } from "../services/approval-policy.js";
import { effectiveDurableRuns } from "../services/durable-default.js";
import { runControlAck } from "../services/run-control-ack.js";
import { emitResourceChanged } from "../services/resource-events.js";
import { ApprovalGrantBodySchema, BatchItemDecisionsSchema, extractApprovalOpts } from "./approval-grant-body.js";
import { withRunDefaults, type ResolvedRunDefaults, type RunDefaultsRequest } from "../services/run-defaults.js";
import { runLineageRouter } from "./run-lineage-routes.js";
import { runReceiptRouter } from "./run-receipt-routes.js";
import { BUDGET_OVERRIDE_HEADER, blockedAsValue } from "../services/budget-gate.js";
import { steerRefusalText, steerStatusOf, validateSteerText } from "../services/chat-turn-steering.js";
import type { LiveGatewaySteerOutcome } from "../services/gateway-live-runs.js";

/** Control surface over gateway-managed runs (cron, heartbeat, manual Run now, Reflex): `GatewayProcessManager` satisfies it. */
export interface GatewayRunControl {
  readonly isRunLive: (runId: string) => boolean;
  readonly steerRun: (runId: string, text: string) => LiveGatewaySteerOutcome;
  readonly stopRun: (runId: string) => Promise<boolean>;
}

/**
 * Body schema for `POST /api/runs`: the run-launch inputs plus the shared
 * {@link AgentConfigBodyFields} that `ChatSessionConfigBody` also spreads, so a
 * desk run and a chat session accept the same agent config (pinned by
 * `chat-runs-config-drift.test.ts`).
 */
export const RunConfigBody = t.Object({
  prompt: t.String(),
  agentName: t.Optional(t.String()),
  variables: t.Optional(t.Array(t.Unknown())),
  variableValues: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number()]))),
  ...AgentConfigBodyFields,
});

/** Answer a `CortexConflictError` (a decision the chat cannot take right now) as 409 with its message. */
const conflictAnswer =
  (set: { status?: number | string }) =>
  (e: CortexConflictError): Effect.Effect<{ error: string }> =>
    Effect.sync(() => {
      set.status = 409;
      return { error: e.message };
    });

type ModelTier = "haiku" | "sonnet" | "opus";
const MODEL_TIERS: readonly ModelTier[] = ["haiku", "sonnet", "opus"];

/** Keeps only the known tier keys of a `modelRouting.tierModels` record. */
function pickTierModels(
  raw: Readonly<Record<string, string>> | undefined,
): Partial<Record<ModelTier, string>> | undefined {
  if (!raw) return undefined;
  const out: Partial<Record<ModelTier, string>> = {};
  for (const tier of MODEL_TIERS) {
    const model = raw[tier];
    if (typeof model === "string" && model.trim() !== "") out[tier] = model;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The {@link LaunchParams} a `POST /api/runs` body asks for. Pure: `workspace` is
 * the directory the caller already checked (the run route refuses a bad one with
 * 400). Shared with `POST /api/agent-config/source`, so "Export as code" reads a
 * body exactly as a desk run does.
 */
export function runBodyToLaunchParams(b: Static<typeof RunConfigBody>, workspace: string | undefined): LaunchParams {
  const parsedDocuments = parseDocumentSpecs(b.documents);
  const shellOptions = parseCortexShellOptions(b.terminalShellOptions);
  const additionalRoots = parseCortexAdditionalRoots(b.additionalRoots);
  const agentTools = parseAgentToolEntries(b.agentTools);
  const variables = parseVariableDefs(b.variables);
  const tierModels = pickTierModels(b.modelRouting?.tierModels);
  const approvalPolicy = effectiveApprovalPolicy(b);
  const durableRuns = effectiveDurableRuns(b);
  const toolPosture = parseToolPosture(b.toolPosture);
  return {
    prompt: b.prompt,
    ...(b.provider         ? { provider:         b.provider }         : {}),
    ...(b.model            ? { model:            b.model }            : {}),
    ...(b.tools            ? { tools:            b.tools }            : {}),
    ...(typeof b.additionalToolNames === "string" && b.additionalToolNames.trim() !== ""
      ? { additionalToolNames: b.additionalToolNames.trim() }
      : {}),
    ...(b.mcpServerIds?.length ? { mcpServerIds: b.mcpServerIds } : {}),
    ...(agentTools ? { agentTools } : {}),
    ...(b.dynamicSubAgents ? { dynamicSubAgents: b.dynamicSubAgents } : {}),
    ...(b.strategy         ? { strategy:         b.strategy }         : {}),
    ...(b.temperature != null ? { temperature:   b.temperature }      : {}),
    ...(b.maxIterations    ? { maxIterations:    b.maxIterations }    : {}),
    ...(typeof b.minIterations === "number" && Number.isFinite(b.minIterations) && b.minIterations > 0
      ? { minIterations: b.minIterations }
      : {}),
    ...(b.systemPrompt     ? { systemPrompt:     b.systemPrompt }     : {}),
    ...(b.agentName        ? { agentName:        b.agentName }        : {}),
    ...(b.maxTokens        ? { maxTokens:        b.maxTokens }        : {}),
    ...(b.numCtx           ? { numCtx:           b.numCtx }           : {}),
    ...(typeof b.thinking === "boolean" ? { thinking: b.thinking } : {}),
    ...(b.timeout          ? { timeout:          b.timeout }          : {}),
    ...(b.retryPolicy      ? { retryPolicy:      b.retryPolicy }      : {}),
    ...(b.fallbacks        ? { fallbacks:        b.fallbacks }        : {}),
    ...(b.metaTools        ? { metaTools:        b.metaTools }        : {}),
    ...(b.observability    ? { observability:    b.observability }    : {}),
    ...(b.verificationStep ? { verificationStep: b.verificationStep } : {}),
    ...(b.runtimeVerification === true ? { runtimeVerification: true as const } : {}),
    ...(b.terminalTools === true ? { terminalTools: true as const } : {}),
    ...(typeof b.terminalShellAdditionalCommands === "string" &&
    b.terminalShellAdditionalCommands.trim() !== ""
      ? { terminalShellAdditionalCommands: b.terminalShellAdditionalCommands.trim() }
      : {}),
    ...(typeof b.terminalShellAllowedCommands === "string" &&
    b.terminalShellAllowedCommands.trim() !== ""
      ? { terminalShellAllowedCommands: b.terminalShellAllowedCommands.trim() }
      : {}),
    ...(b.observabilityVerbosity ? { observabilityVerbosity: b.observabilityVerbosity } : {}),
    ...(b.taskContext && Object.keys(b.taskContext).length > 0 ? { taskContext: b.taskContext } : {}),
    ...(b.healthCheck === true ? { healthCheck: true as const } : {}),
    ...(() => {
      const skills = parseCortexSkillsConfig(b.skills);
      return skills ? { skills } : {};
    })(),
    ...(variables ? { variables } : {}),
    ...(b.variableValues ? { variableValues: b.variableValues } : {}),
    ...(b.strategySwitching != null ? { strategySwitching: b.strategySwitching } : {}),
    ...(b.auditRationale === true ? { auditRationale: true as const } : {}),
    ...(b.memory ? { memory: b.memory } : {}),
    ...(b.contextSynthesis ? { contextSynthesis: b.contextSynthesis } : {}),
    ...(b.guardrails ? { guardrails: b.guardrails } : {}),
    ...(b.persona ? { persona: b.persona } : {}),
    ...(b.outputSchema && Object.keys(b.outputSchema).length > 0 ? { outputSchema: b.outputSchema } : {}),
    ...(b.harness && Object.keys(b.harness).length > 0 ? { harness: b.harness } : {}),
    ...(parsedDocuments ? { documents: parsedDocuments } : {}),
    ...(b.outputSchemaOnParseFail ? { outputSchemaOnParseFail: b.outputSchemaOnParseFail } : {}),
    ...(b.budget && ((b.budget.tokenLimit ?? 0) > 0 || (b.budget.costLimit ?? 0) > 0) ? { budget: b.budget } : {}),
    ...(b.grounding?.mode ? { grounding: b.grounding } : {}),
    ...(b.fabricationGuard ? { fabricationGuard: b.fabricationGuard } : {}),
    ...(() => {
      const judgment = parseCortexJudgmentConfig(b.judgment);
      return judgment ? { judgment } : {};
    })(),
    ...(b.modelRouting?.enabled
      ? {
          modelRouting: {
            enabled: true,
            ...(b.modelRouting.minTier ? { minTier: b.modelRouting.minTier } : {}),
            ...(tierModels ? { tierModels } : {}),
          },
        }
      : {}),
    ...(b.rawConfig && typeof b.rawConfig === "object" && Object.keys(b.rawConfig).length > 0 ? { rawConfig: b.rawConfig } : {}),
    ...(durableRuns ? { durableRuns } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(b.askBeforeRiskyTools === false ? { askBeforeRiskyTools: false as const } : {}),
    // The body schema only admits the six posture literals; parse again so a stray value never reaches a lease.
    ...(toolPosture ? { toolPosture } : {}),
    ...(workspace ? { workspace } : {}),
    ...(additionalRoots ? { additionalRoots } : {}),
    ...(shellOptions ? { terminalShellOptions: shellOptions } : {}),
  };
}

export const runsRouter = (
  storeLayer: Layer.Layer<CortexStoreService>,
  runnerLayer: Layer.Layer<CortexRunnerService>,
  causeReader: RunCauseReader = makeRunCauseReader(),
  compareReader: RunCompareReader = makeRunCompareReader(),
  /** Saved Settings defaults for the fields a body leaves unset (`services/run-defaults.ts`); absent = none applied. */
  runDefaults?: (request: RunDefaultsRequest) => ResolvedRunDefaults,
  /** Live gateway runs, so steer / stop reach a run `CortexRunnerService` does not own; absent = desk runs only. */
  gatewayRuns?: GatewayRunControl,
  /** Trace directory resolver (e.g. scoped to an isolated `dataDir`). Defaults to `traceDirs()`. */
  traceDirsProvider: () => readonly string[] = () => traceDirs(),
) =>
  new Elysia({ prefix: "/api/runs" })
    // Rerun, Fork and lineage (`run-lineage-routes.ts`).
    .use(runLineageRouter(storeLayer, runnerLayer))
    // The receipt kept for a run (`run-receipt-routes.ts`).
    .use(runReceiptRouter(storeLayer, traceDirsProvider))
    .post(
      "/",
      async ({ body, set, headers }) => {
        const b: Static<typeof RunConfigBody> = body;
        if (b.minIterations !== undefined) {
          if (!Number.isFinite(b.minIterations) || !Number.isInteger(b.minIterations) || b.minIterations < 0) {
            set.status = 400;
            return { error: "minIterations must be a non-negative integer." };
          }
          if (
            b.minIterations > 0 &&
            typeof b.maxIterations === "number" &&
            Number.isFinite(b.maxIterations) &&
            b.maxIterations > 0 &&
            b.minIterations > b.maxIterations
          ) {
            set.status = 400;
            return { error: "minIterations cannot exceed maxIterations." };
          }
        }
        const ws = typeof b.workspace === "string" && b.workspace.trim() !== "" ? checkWorkspaceDir(b.workspace) : undefined;
        if (ws && !ws.ok) {
          set.status = 400;
          return { error: ws.error };
        }
        // Code Action cannot run behind the approval gate Cortex builds by default: say so now, not mid-run.
        const conflict = strategyConflictBodyOf(b);
        if (conflict) {
          set.status = 409;
          return conflict;
        }
        const override = headers[BUDGET_OVERRIDE_HEADER];
        const fromBody = runBodyToLaunchParams(b, ws?.ok ? ws.path : undefined);
        const launch = { ...(runDefaults ? withRunDefaults(fromBody, runDefaults) : fromBody), ...(override ? { budgetOverrideToken: override } : {}) };
        const program = Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          return yield* blockedAsValue(runner.start(launch));
        });
        try {
          const out = await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
          if ("budgetBlocked" in out) {
            // A used-up day or month budget: 402 with the block (and the single-use override token).
            set.status = 402;
            return out.budgetBlocked;
          }
          return out;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          set.status = msg.includes("Unresolved template variable") ? 400 : 500;
          return { error: msg };
        }
      },
      {
        body: RunConfigBody,
      },
    )
    .post("/:runId/pause", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        // Answers as soon as the pause is asked for (`pending`: a durable run is ending at its next step);
        // the end arrives over the run's live stream. See `run-control-ack.ts`.
        const requestedAt = Date.now();
        const live = (yield* runner.getActive()).has(params.runId);
        const outcome = yield* runner.pause(params.runId as RunId);
        emitResourceChanged("runs", "pause", params.runId);
        return runControlAck("pause", params.runId, live, outcome, requestedAt);
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .post("/:runId/stop", async ({ params, set }) => {
      // A gateway-managed run (cron / heartbeat / Run now / Reflex) is not a desk run: stop it through its agent.
      if (gatewayRuns?.isRunLive(params.runId)) {
        const requestedAt = Date.now();
        try {
          await gatewayRuns.stopRun(params.runId);
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
        emitResourceChanged("runs", "stop", params.runId);
        return runControlAck("stop", params.runId, true, "not-live", requestedAt);
      }
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        const requestedAt = Date.now();
        const live = (yield* runner.getActive()).has(params.runId);
        const outcome = yield* runner.stop(params.runId as RunId);
        emitResourceChanged("runs", "stop", params.runId);
        return runControlAck("stop", params.runId, live, outcome, requestedAt);
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    // Inject guidance into a live gateway run: `{ text }` → `{ ok: true, receipt }`; 404 not live, 409 refused, 422 bad text.
    .post(
      "/:runId/steer",
      ({ params, body, set }) => {
        const valid = validateSteerText(body.text);
        if (!valid.ok) {
          set.status = steerStatusOf(valid.reason);
          return { ok: false as const, reason: valid.reason, error: steerRefusalText(valid.reason) };
        }
        const out = gatewayRuns?.steerRun(params.runId, valid.trimmed) ?? { live: false as const };
        if (!out.live) {
          set.status = 404;
          return { ok: false as const, reason: "no-live-run" as const, error: `Run ${params.runId} is not live: nothing to steer` };
        }
        if (!out.receipt.accepted) {
          set.status = steerStatusOf(out.receipt.reason);
          return { ok: false as const, reason: out.receipt.reason, error: steerRefusalText(out.receipt.reason) };
        }
        emitResourceChanged("runs", "steer", params.runId);
        return { ok: true as const, receipt: out.receipt };
      },
      { body: t.Object({ text: t.String() }) },
    )
    .post("/:runId/resume", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        yield* runner.resume(params.runId as RunId);
        emitResourceChanged("runs", "resume", params.runId);
        return { ok: true as const };
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .post("/:runId/terminate", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        const requestedAt = Date.now();
        const live = (yield* runner.getActive()).has(params.runId);
        yield* runner.terminate(params.runId as RunId);
        emitResourceChanged("runs", "terminate", params.runId);
        return runControlAck("terminate", params.runId, live, "not-live", requestedAt);
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    // ── Durable HITL (Phase E) ──
    // Pending durable approvals across all runs paused in this process.
    .get("/pending-approvals", async ({ set }) => {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        return { approvals: yield* runner.listPendingApprovals() };
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .post(
      "/:runId/approve",
      async ({ params, body, set }) => {
        const program = Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          yield* runner.approveApproval(params.runId as RunId, body?.reason, body?.gateId, extractApprovalOpts(body));
          emitResourceChanged("approvals", "approved", params.runId);
          return { ok: true as const };
        });
        try {
          return await Effect.runPromise(
            program.pipe(
              Effect.catchTag("CortexConflictError", conflictAnswer(set)),
              Effect.catchTag("CortexNotFoundError", (err) => {
                set.status = 404;
                return Effect.succeed({ error: `Run ${err.id} is not pending approval`, code: "not-found" as const });
              }),
              Effect.provide(runnerLayer),
            ),
          );
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
      },
      // `gateId` answers ONE waiting request: parallel sub-agents share the run id.
      {
        body: t.Optional(
          t.Object({
            reason: t.Optional(t.String()),
            gateId: t.Optional(t.String()),
            grant: t.Optional(ApprovalGrantBodySchema),
            grants: t.Optional(t.Array(ApprovalGrantBodySchema)),
            batchItemDecisions: t.Optional(BatchItemDecisionsSchema),
          }),
        ),
      },
    )
    .post(
      "/:runId/deny",
      async ({ params, body, set }) => {
        const program = Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          // Answers once the decision is taken: the resumed run is never awaited here.
          // `stop` is "Deny and stop": the turn ends and nothing resumes.
          yield* runner.denyApproval(params.runId as RunId, body?.reason ?? "Denied from Cortex", body?.gateId, body?.stop === true ? { stop: true } : undefined);
          emitResourceChanged("approvals", "denied", params.runId);
          return { ok: true as const };
        });
        try {
          return await Effect.runPromise(
            program.pipe(
              Effect.catchTag("CortexConflictError", conflictAnswer(set)),
              Effect.catchTag("CortexNotFoundError", (err) => {
                set.status = 404;
                return Effect.succeed({ error: `Run ${err.id} is not pending approval`, code: "not-found" as const });
              }),
              Effect.provide(runnerLayer),
            ),
          );
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
      },
      { body: t.Optional(t.Object({ reason: t.Optional(t.String()), gateId: t.Optional(t.String()), stop: t.Optional(t.Boolean()) })) },
    )
    // ── Durable interaction rail (Agentic-UI) — request_user_input pauses,
    // clone of the approval routes above. ──
    .get("/pending-interactions", async ({ set }) => {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        return { interactions: yield* runner.listPendingInteractions() };
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .post(
      "/:runId/interaction",
      async ({ params, body, set }) => {
        const program = Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          // A structured ask: the id-keyed map is checked against its questions first, so the
          // person can fix a bad answer instead of it failing inside the waiting run.
          const asked = (yield* runner.listPendingInteractions()).find(
            (p) => p.runId === params.runId && p.interactionId === body.interactionId,
          );
          const checked = checkInteractionAnswer(questionsOfPending(asked ?? {}), body.value);
          if (!checked.ok) return { rejected: checked.error } as const;
          return yield* runner.respondToInteraction(
            params.runId as RunId,
            body.interactionId,
            body.value,
          );
        });
        try {
          const out = await Effect.runPromise(program.pipe(Effect.provide(runnerLayer)));
          if ("rejected" in out) {
            set.status = 422;
            return { error: out.rejected };
          }
          emitResourceChanged("interactions", "answered", params.runId);
          return out;
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
      },
      { body: t.Object({ interactionId: t.String(), value: t.Unknown() }) },
    )
    .delete("/:runId", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        const deleted = yield* store.deleteRun(params.runId);
        if (!deleted) {
          set.status = 404;
          return { error: "Run not found" };
        }
        emitResourceChanged("runs", "delete", params.runId);
        return { ok: true as const, deleted: 1 as const };
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .post(
      "/prune",
      async ({ body, set }) => {
        const program = Effect.gen(function* () {
          const store = yield* CortexStoreService;
          const hours = body.olderThanHours ?? 24 * 7;
          const olderThanMs = Math.max(1, hours) * 60 * 60 * 1000;
          const deleted = yield* store.pruneRuns(olderThanMs, body.includeLive ?? false);
          return { ok: true as const, deleted };
        });
        try {
          return await Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
      },
      {
        body: t.Object({
          olderThanHours: t.Optional(t.Number()),
          includeLive: t.Optional(t.Boolean()),
        }),
      },
    )
    .post("/:runId/recompute-stats", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        const ok = yield* store.recomputeRunStats(params.runId);
        if (!ok) {
          set.status = 404;
          return { error: "Run not found or has no events" };
        }
        return { ok: true as const };
      });
      try {
        return await Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .patch(
      "/:runId/label",
      async ({ params, body, set }) => {
        if (!body.label.trim()) {
          set.status = 400;
          return { error: "label must be a non-empty string" };
        }
        const program = Effect.gen(function* () {
          const store = yield* CortexStoreService;
          const found = yield* store.updateRunLabel(params.runId, body.label);
          return found;
        });
        try {
          const result = await Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
          if (!result.ok) {
            set.status = 404;
            return { error: "Run not found" };
          }
          return { ok: true };
        } catch (e) {
          set.status = 500;
          return { error: String(e) };
        }
      },
      {
        body: t.Object({
          label: t.String(),
        }),
      },
    )
    .get("/", async ({ query }) => {
      const limit = query.limit != null ? Math.max(0, Number(query.limit)) : 50;
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        return yield* store.getRecentRuns(limit);
      });
      return Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
    })
    .get("/:runId/events", async ({ params }) => {
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        return yield* store.getRunEvents(params.runId);
      });
      return Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
    })
    // Raw troubleshooting trace. Serves the framework tracer's JSONL verbatim; when the run has
    // no trace file, falls back to the persisted event log (one JSON object per line) and says so
    // in `x-trace-source` so the download is never silently a different artifact.
    .get("/:runId/trace", async ({ params, set }) => {
      const raw = readRunTraceFile(params.runId, traceDirsProvider());
      const headers = {
        "content-type": "application/x-ndjson; charset=utf-8",
        "content-disposition": `attachment; filename="${params.runId}.jsonl"`,
      };
      if (raw !== undefined) return new Response(raw, { headers: { ...headers, "x-trace-source": "tracer" } });
      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* CortexStoreService;
          return yield* store.getRunEvents(params.runId);
        }).pipe(Effect.provide(storeLayer)),
      );
      if (events.length === 0) {
        set.status = 404;
        return { error: "No trace or events recorded for this run" };
      }
      return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
        headers: { ...headers, "x-trace-source": "cortex-events" },
      });
    })
    // Why the run ended: the framework's trace diagnosis (`rax-diagnose cause`) over the
    // tracer JSONL, cached per run. `{ available: false }` when the run has no trace file.
    .get("/:runId/cause", async ({ params, set }) => {
      try {
        return await Effect.runPromise(causeReader.causeOf(params.runId));
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    // Compare two runs: summary + config difference always, the framework replay
    // `diffTraces` step diff when both runs recorded a trace (`services/run-compare.ts`).
    .get("/compare", async ({ query, set }) => {
      const a = typeof query.a === "string" ? query.a.trim() : "";
      const b = typeof query.b === "string" ? query.b.trim() : "";
      if (!a || !b) {
        set.status = 400;
        return { error: "Pass two run ids: ?a=<runId>&b=<runId>" };
      }
      try {
        const r = await Effect.runPromise(compareReader.compare(a, b).pipe(Effect.provide(storeLayer)));
        if (r instanceof CortexNotFoundError) {
          set.status = 404;
          return { error: `Run not found: ${r.id}`, runId: r.id };
        }
        return r;
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    })
    .get("/:runId", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        // Use getRunDetail which includes raw debrief JSON for the UI
        const run = yield* store.getRunDetail(params.runId);
        if (Option.isSome(run)) return { source: "store" as const, ...run.value };
        // No run row: a run that exists only as a trace file answers 200 (`source: "trace"`), so the
        // run view opens it without a failed request; only an id with neither is a 404.
        const traced = yield* readTraceOnlyRun(causeReader, params.runId);
        if (traced) return traced;
        set.status = 404;
        return { error: "Run not found" };
      });
      return Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
    });
