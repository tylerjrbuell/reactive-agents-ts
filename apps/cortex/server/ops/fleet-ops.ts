/**
 * `worker.*`, `team.*` and `peer.*` Cortex operations (`team.delegate` and `peer.*` come from `services/fleet-ops.ts`).
 * Delegates directly to `services/bot-workers.ts` and `services/fleet-team.ts`.
 */
import { Effect, Schema } from "effect";
import {
  clearCompletedBotWorkers,
  listBotWorkers,
  messageBotWorker,
  spawnBotWorker,
  stopBotWorker,
} from "../services/bot-workers.js";
import { getBotWorkerWakeupService } from "../services/bot-worker-wakeup.js";
import { startWorkerMessageTurn } from "../services/bot-worker-message-turn.js";
import { FLEET_PEER_OPS } from "../services/fleet-ops.js";
import {
  getBotTeam,
  listFleetBots,
  updateBotTeam,
  type PeerDelegationContract,
} from "../services/fleet-team.js";
import {
  CortexOpError,
  EmptyInputSchema,
  UnknownRecordSchema,
  defineCortexOp,
  notifyMutated,
  optBool,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const ListWorkersInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot ID whose subagent workers to list." }),
});

const SpawnWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot ID under which to spawn this worker." }),
  name: Schema.String.annotations({ description: "Display name for the subagent worker." }),
  slug: optStr("Optional lowercase slug, auto-generated from name when omitted."),
  provider: optStr("Optional LLM provider ID; inherits parent Bot provider when omitted."),
  model: optStr("Optional model ID; inherits parent Bot model when omitted."),
  toolPosture: Schema.optional(
    Schema.Literal("read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit").annotations({
      description:
        "Tool posture narrowed to child <= parent: read-only, require-approval, edits-only, auto, answer-for-me, or explicit.",
    }),
  ),
  budgetCapUsd: optNum("Optional per-worker spend cap in USD."),
  systemPrompt: optStr("Optional custom system instructions for this worker."),
  wakeParentOnDone: optBool("Whether to wake the parent Bot when this worker completes (default true)."),
});

const MessageWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot ID owning the worker." }),
  workerId: Schema.String.annotations({ description: "Worker ID or slug to message." }),
  message: Schema.String.annotations({ description: "Directive message to append to the worker chat session." }),
});

const StopWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot ID owning the worker." }),
  workerId: Schema.String.annotations({ description: "Worker ID or slug to stop." }),
});

const ClearWorkersInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot ID whose completed workers to clear." }),
});

const GetTeamInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot ID to inspect team role and peer contracts." }),
});

const UpdateTeamInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot ID to update." }),
  role: Schema.optional(
    Schema.Literal("specialist", "orchestrator").annotations({
      description: "Fleet role: specialist or orchestrator.",
    }),
  ),
  pattern: Schema.optional(
    Schema.Literal("router", "fanout-synthesis", "maker-checker").annotations({
      description: "Teamwork pattern: router, fanout-synthesis, or maker-checker.",
    }),
  ),
  maxParallelLegs: optNum("Maximum concurrent peer legs between 1 and 8."),
  peers: Schema.optional(
    Schema.Array(UnknownRecordSchema).annotations({
      description: "Optional list of peer delegation contract objects.",
    }),
  ),
});

/** All `worker.*` and `team.*` operations. */
export const FLEET_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "worker.list",
    summary: "List persistent subagent workers under a parent Cortex bot.",
    effect: "read",
    input: ListWorkersInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const parentBotId = yield* requireTrimmed(input.parentBotId, "parentBotId");
        const res = yield* Effect.sync(() => listBotWorkers(deps.db, parentBotId));
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        return { workers: res.workers };
      }),
  }),

  defineCortexOp({
    id: "worker.spawn",
    summary: "Spawn a persistent subagent worker under a parent Cortex bot with narrowed tool posture.",
    effect: "write",
    offerable: true,
    input: SpawnWorkerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const parentBotId = yield* requireTrimmed(input.parentBotId, "parentBotId");
        const name = yield* requireTrimmed(input.name, "name");
        const res = yield* Effect.sync(() =>
          spawnBotWorker(deps.db, parentBotId, {
            name,
            ...(input.slug?.trim() ? { slug: input.slug.trim() } : {}),
            ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
            ...(input.model?.trim() ? { model: input.model.trim() } : {}),
            ...(input.toolPosture !== undefined ? { toolPosture: input.toolPosture } : {}),
            ...(input.budgetCapUsd !== undefined ? { budgetCapUsd: input.budgetCapUsd } : {}),
            ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt.trim() } : {}),
            ...(input.wakeParentOnDone !== undefined ? { wakeParentOnDone: input.wakeParentOnDone } : {}),
          }),
        );
        if (!res.ok) {
          const message =
            res.code === "not-found"
              ? `${res.error} Call autonomic.list to list valid Autonomic IDs.`
              : res.error;
          return yield* Effect.fail(new CortexOpError({ message, code: res.code }));
        }
        if (input.wakeParentOnDone !== false) {
          const wakeup = getBotWorkerWakeupService();
          if (wakeup) {
            yield* Effect.tryPromise({
              try: () => wakeup.registerWorkerWaits({ parentBotId, workerId: res.worker.id }),
              catch: () => undefined,
            }).pipe(Effect.ignore);
          }
        }
        notifyMutated(deps, "bot-workers", "spawn", res.worker.id);
        return { worker: res.worker };
      }),
  }),

  defineCortexOp({
    id: "worker.message",
    summary: "Send a directive message to a persistent subagent worker chat session.",
    effect: "write",
    input: MessageWorkerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const parentBotId = yield* requireTrimmed(input.parentBotId, "parentBotId");
        const workerId = yield* requireTrimmed(input.workerId, "workerId");
        const message = yield* requireTrimmed(input.message, "message");
        // The delivery below stores the directive exactly once (as the turn's user message, or appended durably).
        const res = yield* Effect.sync(() =>
          messageBotWorker(deps.db, parentBotId, workerId, message, { skipTranscript: true }),
        );
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        // Run a real turn on the worker session (or append durably when no runner is installed / it is busy).
        const delivery = yield* Effect.promise(() => startWorkerMessageTurn(deps.db, res.worker, res.message));
        notifyMutated(deps, "bot-workers", "message", res.worker.id);
        return { worker: res.worker, sessionId: res.sessionId, message: res.message, delivery };
      }),
  }),

  defineCortexOp({
    id: "worker.stop",
    summary: "Stop a running persistent subagent worker.",
    effect: "write",
    input: StopWorkerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const parentBotId = yield* requireTrimmed(input.parentBotId, "parentBotId");
        const workerId = yield* requireTrimmed(input.workerId, "workerId");
        const res = yield* Effect.sync(() => stopBotWorker(deps.db, parentBotId, workerId));
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        notifyMutated(deps, "bot-workers", "stop", res.worker.id);
        return { worker: res.worker };
      }),
  }),

  defineCortexOp({
    id: "worker.clear",
    summary: "Archive and clear completed subagent workers for a parent Cortex bot.",
    effect: "destructive",
    input: ClearWorkersInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const parentBotId = yield* requireTrimmed(input.parentBotId, "parentBotId");
        const res = yield* Effect.sync(() => clearCompletedBotWorkers(deps.db, parentBotId));
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        notifyMutated(deps, "bot-workers", "clear", parentBotId);
        return { clearedCount: res.clearedCount };
      }),
  }),

  defineCortexOp({
    id: "team.list",
    summary: "List all configured bots in the Cortex fleet with role, tool posture, model, and peer count.",
    effect: "read",
    input: EmptyInputSchema,
    output: UnknownRecordSchema,
    run: (deps) =>
      Effect.sync(() => ({
        bots: listFleetBots(deps.db),
      })),
  }),

  defineCortexOp({
    id: "team.get",
    summary: "Read a bot fleet role, parent posture, teamwork pattern, and peer delegation contracts.",
    effect: "read",
    input: GetTeamInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const botId = yield* requireTrimmed(input.botId, "botId");
        const res = yield* Effect.sync(() => getBotTeam(deps.db, botId));
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        return {
          botId: res.botId,
          role: res.role,
          parentPosture: res.parentPosture,
          teamConfig: res.teamConfig,
        };
      }),
  }),

  defineCortexOp({
    id: "team.update",
    summary: "Update a bot fleet role, teamwork pattern, and peer delegation contracts.",
    effect: "write",
    offerable: true,
    input: UpdateTeamInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const botId = yield* requireTrimmed(input.botId, "botId");
        const existing = yield* Effect.sync(() => getBotTeam(deps.db, botId));
        if (!existing.ok) {
          return yield* Effect.fail(new CortexOpError({ message: existing.error, code: existing.code }));
        }
        const hasTeamFields =
          input.pattern !== undefined ||
          input.maxParallelLegs !== undefined ||
          input.peers !== undefined;
        const teamConfig = hasTeamFields
          ? {
              pattern: input.pattern ?? existing.teamConfig?.pattern ?? "router",
              peers: (input.peers as readonly PeerDelegationContract[] | undefined) ?? existing.teamConfig?.peers ?? [],
              ...(input.maxParallelLegs !== undefined
                ? { maxParallelLegs: input.maxParallelLegs }
                : existing.teamConfig?.maxParallelLegs !== undefined
                  ? { maxParallelLegs: existing.teamConfig.maxParallelLegs }
                  : {}),
            }
          : undefined;
        const res = yield* Effect.sync(() =>
          updateBotTeam(deps.db, botId, {
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(teamConfig !== undefined ? { teamConfig } : {}),
          }),
        );
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
        }
        notifyMutated(deps, "autonomics", "team-update", res.botId);
        return {
          ok: true,
          botId: res.botId,
          role: res.role,
          teamConfig: res.teamConfig,
        };
      }),
  }),

  // `team.delegate`, `peer.send`, `peer.reply` (services/fleet-ops.ts).
  ...FLEET_PEER_OPS,
];
