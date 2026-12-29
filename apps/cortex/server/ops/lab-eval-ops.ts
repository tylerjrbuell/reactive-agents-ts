/**
 * `lab.*` and `eval.*` Cortex operations.
 * Delegates directly to `db/queries.ts`, `db/eval-queries.ts`, and `services/eval-gate.ts`.
 */
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { countCases, getCase, latestResultsOfSet, listCases, listSets } from "../db/eval-queries.js";
import {
  createGatewayAgent,
  deleteGatewayAgent,
  getGatewayAgent,
  getGatewayAgents,
  updateGatewayAgent,
} from "../db/queries.js";
import { evaluateEvalSetGate } from "../services/eval-gate.js";
import { parseToolPosture } from "../services/tool-posture.js";
import {
  CortexOpError,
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

const ListLabAgentsInput = Schema.Struct({
  type: optStr("Optional agent type filter: ad-hoc or gateway."),
  limit: optNum("Maximum agents to return (default 20, max 50)."),
});

const VALID_TOOL_POSTURES = "read-only, require-approval, edits-only, auto, answer-for-me, explicit";

/** Validate `config.toolPosture` when supplied on `lab.save`; returns a plain-prose error or `undefined`. */
function validateLabSaveConfig(config: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!config || !Object.hasOwn(config, "toolPosture") || config.toolPosture === undefined) {
    return undefined;
  }
  if (parseToolPosture(config.toolPosture) === undefined) {
    return `Invalid "config.toolPosture" value "${String(config.toolPosture)}". Expected one of: ${VALID_TOOL_POSTURES}.`;
  }
  return undefined;
}

const SaveLabAgentInput = Schema.Struct({
  agentId: optStr("Optional existing agentId to update; omit to create a new saved agent."),
  name: Schema.String.annotations({ description: "Display name for the Lab agent." }),
  type: Schema.optional(
    Schema.Literal("ad-hoc", "gateway").annotations({ description: "Agent type: ad-hoc or gateway." }),
  ),
  config: optObj("Optional normalized Cortex agent configuration object."),
});

const DeleteLabAgentInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Saved Lab agent ID to delete." }),
});

const ListEvalCasesInput = Schema.Struct({
  setId: optStr("Optional eval set ID filter."),
  limit: optNum("Max cases per set to return (default 20, max 50)."),
});

const RunEvalCaseInput = Schema.Struct({
  caseId: Schema.String.annotations({ description: "Saved eval case ID to run." }),
  provider: optStr("Optional LLM provider override."),
  model: optStr("Optional model override."),
  strategy: optStr("Optional reasoning strategy override."),
  maxIterations: optNum("Optional max iterations override."),
});

const EvalGateInput = Schema.Struct({
  setId: Schema.String.annotations({ description: "Saved eval set ID to evaluate." }),
  baselineBatchId: optStr("Optional baseline batch ID."),
  candidateBatchId: optStr("Optional candidate batch ID."),
  metric: optStr("Optional metric name."),
  maxRegressionPp: optNum("Optional maximum allowed pass-rate regression in percentage points."),
  maxTokenOverheadPct: optNum("Optional maximum allowed billed-token overhead percentage."),
});

/** All `lab.*` and `eval.*` operations. */
export const LAB_EVAL_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "lab.list",
    summary: "List saved Cortex Lab and Gateway agents.",
    effect: "read",
    input: ListLabAgentsInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const limit = (yield* clampPositiveInt(input.limit, "limit", 50)) ?? 20;
        const typeFilter = input.type?.trim() || undefined;
        const rows = getGatewayAgents(deps.db)
          .filter((r) => !typeFilter || r.agent_type === typeFilter)
          .slice(0, limit);
        return {
          agents: rows.map((r) => ({
            agentId: r.agent_id,
            name: r.name,
            type: r.agent_type,
            status: r.status,
            createdAt: r.created_at,
          })),
        };
      }),
  }),

  defineCortexOp({
    id: "lab.save",
    summary: "Create or update a saved Cortex Lab agent configuration.",
    effect: "write",
    offerable: true,
    input: SaveLabAgentInput,
    output: UnknownRecordSchema,
    validate: (input) => validateLabSaveConfig(input.config),
    run: (deps, input) =>
      Effect.gen(function* () {
        const name = yield* requireTrimmed(input.name, "name");
        const configError = validateLabSaveConfig(input.config);
        if (configError) {
          return yield* Effect.fail(
            new CortexOpError({
              message: configError,
              code: "invalid-params",
              protocolInvalidParams: true,
            }),
          );
        }
        const type = input.type ?? "ad-hoc";
        const configJson = JSON.stringify(input.config ?? {});
        const existingId = input.agentId?.trim();
        if (existingId) {
          const existing = getGatewayAgent(deps.db, existingId);
          if (!existing) {
            return yield* Effect.fail(
              new CortexOpError({ message: `Lab agent "${existingId}" not found.`, code: "not-found" }),
            );
          }
          updateGatewayAgent(deps.db, existingId, { name, config: configJson });
          notifyMutated(deps, "lab", "update", existingId);
          return { ok: true, action: "updated", agentId: existingId, name, type: existing.agent_type };
        }
        const agentId = randomUUID();
        createGatewayAgent(deps.db, agentId, name, configJson, null, type);
        notifyMutated(deps, "lab", "create", agentId);
        return { ok: true, action: "created", agentId, name, type };
      }),
  }),

  defineCortexOp({
    id: "lab.delete",
    summary: "Permanently delete a saved Cortex Lab agent by ID.",
    effect: "destructive",
    input: DeleteLabAgentInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const agentId = yield* requireTrimmed(input.agentId, "agentId");
        const existing = getGatewayAgent(deps.db, agentId);
        if (!existing) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Lab agent "${agentId}" not found.`, code: "not-found" }),
          );
        }
        deps.stopAgentProcess?.(agentId);
        deleteGatewayAgent(deps.db, agentId);
        deps.agentRemoved?.(agentId);
        notifyMutated(deps, "lab", "delete", agentId);
        return { deleted: true, agentId };
      }),
  }),

  defineCortexOp({
    id: "eval.list",
    summary: "List saved Cortex eval sets and cases with latest verdicts.",
    effect: "read",
    input: ListEvalCasesInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const limit = (yield* clampPositiveInt(input.limit, "limit", 50)) ?? 20;
        const setId = input.setId?.trim() || undefined;
        const sets = listSets(deps.db).filter((s) => !setId || s.id === setId);
        return {
          sets: sets.map((s) => {
            const latest = latestResultsOfSet(deps.db, s.id);
            const cases = listCases(deps.db, s.id)
              .slice(0, limit)
              .map((c) => {
                const last = latest.get(c.id);
                return {
                  id: c.id,
                  name: c.name,
                  task: c.task.slice(0, 160),
                  expectationsCount: c.expectations.length,
                  ...(last ? { latestVerdict: last.verdict, latestAt: last.startedAt } : {}),
                };
              });
            return {
              id: s.id,
              name: s.name,
              description: s.description,
              caseCount: countCases(deps.db, s.id),
              cases,
            };
          }),
        };
      }),
  }),

  defineCortexOp({
    id: "eval.run",
    summary: "Start a graded run for a saved evaluation case.",
    effect: "write",
    offerable: true,
    input: RunEvalCaseInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const caseId = yield* requireTrimmed(input.caseId, "caseId");
        const evalCase = getCase(deps.db, caseId);
        if (!evalCase) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Eval case "${caseId}" not found.`, code: "not-found" }),
          );
        }
        if (!deps.runEvalCase) {
          return yield* Effect.fail(
            new CortexOpError({ message: "Eval runner is not wired in this runtime.", code: "service-unavailable" }),
          );
        }
        const runner = deps.runEvalCase;
        const res = yield* Effect.tryPromise({
          try: () =>
            runner(caseId, {
              ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
              ...(input.model?.trim() ? { model: input.model.trim() } : {}),
              ...(input.strategy?.trim() ? { strategy: input.strategy.trim() } : {}),
              ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
            }),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: "tool-error" }));
        }
        notifyMutated(deps, "evals", "run", caseId);
        return { ok: true, caseId, batchId: res.batchId };
      }),
  }),

  defineCortexOp({
    id: "eval.gate",
    summary: "Run the canonical regression gate on a saved Cortex eval set.",
    effect: "read",
    input: EvalGateInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const setId = yield* requireTrimmed(input.setId, "setId");
        const outcome = evaluateEvalSetGate(deps.db, setId, {
          ...(input.baselineBatchId?.trim() ? { baselineBatchId: input.baselineBatchId.trim() } : {}),
          ...(input.candidateBatchId?.trim() ? { candidateBatchId: input.candidateBatchId.trim() } : {}),
          ...(input.metric?.trim() ? { metric: input.metric.trim() } : {}),
          ...(input.maxRegressionPp !== undefined ? { maxRegressionPp: input.maxRegressionPp } : {}),
          ...(input.maxTokenOverheadPct !== undefined ? { maxTokenOverheadPct: input.maxTokenOverheadPct } : {}),
        });
        if (!outcome.ok) {
          return yield* Effect.fail(new CortexOpError({ message: outcome.error, code: "tool-error" }));
        }
        return outcome.data;
      }),
  }),
];
