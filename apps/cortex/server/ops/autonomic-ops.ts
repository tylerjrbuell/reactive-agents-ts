/**
 * `autonomic.*` Cortex operations (Autonomic = persistent autonomous BotHome entity).
 * Delegates directly to `services/autonomics.ts` and `services/policy-audit.ts`.
 */
import { Effect, Schema } from "effect";
import {
  createAutonomic,
  deleteAutonomic,
  listAutonomics,
  updateAutonomic,
  validateAutonomicId,
  type CreateAutonomicInput,
  type UpdateAutonomicInput,
} from "../services/autonomics.js";
import { projectPolicyAuditLog } from "../services/policy-audit.js";
import {
  CortexOpError,
  EmptyInputSchema,
  UnknownRecordSchema,
  clampPositiveInt,
  defineCortexOp,
  notifyMutated,
  opErrorMessage,
  optBool,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const GetBotInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot (autonomic) ID." }),
  auditLimit: optNum("Max policy audit entries (default 25, max 200)."),
});

const CreateBotInput = Schema.Struct({
  id: Schema.String.annotations({ description: "Lowercase slug ID for the bot." }),
  name: Schema.String.annotations({ description: "Display name for the bot." }),
  description: optStr("Optional bot description."),
  provider: optStr("Optional LLM provider."),
  model: optStr("Optional model name."),
  soul: optStr(
    "Complete SOUL instructions (SOUL.md content) defining mission/role, operating rules, autonomy boundaries, and verification/output format.",
  ),
  systemPrompt: optStr("Optional system prompt alias for soul."),
  prompt: optStr("Optional default task prompt."),
  toolPosture: Schema.optional(
    Schema.Literal("read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit").annotations({
      description: "Optional tool posture: read-only, require-approval, edits-only, auto, answer-for-me, or explicit.",
    }),
  ),
  enabled: optBool("Optional enabled state (default true)."),
  maxIterations: optNum("Optional max iterations."),
});

const UpdateBotInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot ID to update." }),
  patch: UnknownRecordSchema.annotations({ description: "Partial bot update fields." }),
});

const DeleteBotInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot ID to delete." }),
});

/** All `autonomic.*` operations in canonical order. */
export const AUTONOMIC_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "autonomic.list",
    mcpName: "cortex_list_bots",
    mcpTitle: "List Cortex Bots",
    summary: "List all configured Cortex bots (autonomics) with status, policy summary, and live run rollups.",
    effect: "read",
    input: EmptyInputSchema,
    output: UnknownRecordSchema,
    run: (deps) =>
      Effect.tryPromise({
        try: () => listAutonomics(deps.db, deps.gateway, deps.inboxOpts),
        catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
      }).pipe(
        Effect.map((listed) => ({
          bots: listed.autonomics,
          warnings: listed.warnings,
        })),
      ),
  }),

  defineCortexOp({
    id: "autonomic.get",
    mcpName: "cortex_get_bot",
    mcpTitle: "Get Cortex Bot",
    summary: "Get one Cortex bot by ID along with its recent policy audit log entries.",
    effect: "read",
    input: GetBotInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const botId = yield* requireTrimmed(input.botId, "botId");
        const auditLimit = (yield* clampPositiveInt(input.auditLimit, "auditLimit", 200)) ?? 25;
        const listed = yield* Effect.tryPromise({
          try: () => listAutonomics(deps.db, deps.gateway, deps.inboxOpts),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        const bot = listed.autonomics.find((b) => b.id === botId);
        if (!bot) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Bot "${botId}" not found.`, code: "not-found" }),
          );
        }
        const audit = projectPolicyAuditLog(deps.db, { agentId: botId, limit: auditLimit });
        return { bot, audit };
      }),
  }),

  defineCortexOp({
    id: "autonomic.create",
    mcpName: "cortex_create_bot",
    mcpTitle: "Create Cortex Bot",
    summary: "Create a new Cortex bot (autonomic) manifest.",
    effect: "write",
    offerable: true,
    input: CreateBotInput,
    output: UnknownRecordSchema,
    validate: (input) => {
      const idRes = validateAutonomicId(input.id);
      if (!idRes.ok) return idRes.error;
      if (typeof input.name !== "string" || input.name.trim() === "") {
        return 'Field "name" must be a non-empty string.';
      }
      return undefined;
    },
    run: (deps, input) =>
      Effect.gen(function* () {
        const id = yield* requireTrimmed(input.id, "id");
        const name = yield* requireTrimmed(input.name, "name");
        const payload: CreateAutonomicInput = {
          ...input,
          id,
          name,
        };
        const res = yield* Effect.tryPromise({
          try: () => createAutonomic(deps.db, deps.gateway, payload),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "create", res.entry.id);
        return { bot: res.entry };
      }),
  }),

  defineCortexOp({
    id: "autonomic.update",
    mcpName: "cortex_update_bot",
    mcpTitle: "Update Cortex Bot",
    summary: "Update an existing Cortex bot by ID.",
    effect: "write",
    offerable: true,
    input: UpdateBotInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const botId = yield* requireTrimmed(input.botId, "botId");
        if (input.patch === null || typeof input.patch !== "object" || Array.isArray(input.patch)) {
          return yield* Effect.fail(
            new CortexOpError({
              message: 'Missing or invalid "patch" (expected JSON object).',
              code: "invalid-params",
              protocolInvalidParams: true,
            }),
          );
        }
        const res = yield* Effect.tryPromise({
          try: () => updateAutonomic(deps.db, deps.gateway, botId, input.patch as UpdateAutonomicInput),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "update", res.entry.id);
        return { bot: res.entry };
      }),
  }),

  defineCortexOp({
    id: "autonomic.delete",
    summary: "Delete a Cortex bot (autonomic) by ID.",
    effect: "destructive",
    input: DeleteBotInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const botId = yield* requireTrimmed(input.botId, "botId");
        const res = yield* Effect.sync(() => deleteAutonomic(deps.db, deps.gateway, botId));
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "delete", botId);
        return { deleted: true, botId };
      }),
  }),
];
