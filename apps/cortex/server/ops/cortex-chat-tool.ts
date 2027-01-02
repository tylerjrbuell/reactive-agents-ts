/**
 * Single registry-projected in-chat `cortex` tool (`apps/cortex/server/ops/cortex-chat-tool.ts`).
 *
 * Replaces the 8 hand-written `*-chat-tools.ts` files and intent-regex routers with one
 * `{ op, input }` tool backed directly by `apps/cortex/server/ops/registry.ts` (all 51 ops):
 * - Per-call `effectOf` delegates to `getCortexOp(op)?.effect ?? "unknown"` so `ToolPolicyGate`
 *   and Cortex's 4-row `ToolEffect` posture table enforce read / write / destructive per call.
 * - Offer-Truthfulness Invariant: under `read-only` posture, only `effect === "read"` ops are
 *   advertised in the `op` enum and description, and non-read calls fail closed.
 * - Item 267 deterministic healing: unknown `op` fails with top-3 Levenshtein suggestions;
 *   schema decode failures return a 1-line plain-prose field error; `not-found` / `not_found`
 *   errors include an actionable hint to call the corresponding `*.list` op.
 */
import { Effect, Either, ParseResult, Schema } from "effect";
import { defineTool, ToolExecutionError, type DefinedTool } from "@reactive-agents/tools";
import {
  CORTEX_SKILL_NAME,
  CORTEX_TOOL_NAME,
  type AnyCortexOp,
  type CortexOpDeps,
  type CortexOpError,
} from "./types.js";
import { getCortexOp, listCortexOps } from "./registry.js";
import { cortexOpInputIssues, decodeCortexOpInput } from "./decode-input.js";
import { buildOfferRecord } from "./offer-store.js";
import type { ToolPosture } from "../services/tool-posture.js";

export { CORTEX_SKILL_NAME, CORTEX_TOOL_NAME };

/** Plain-prose, brace-free system prompt line added when the `cortex` tool is attached. */
export const CORTEX_SYSTEM_LINE =
  "You can inspect and control Cortex (bots/autonomics, triggers/reflexes, runs, inbox gates, fleet teams, workers, memory, MCP servers, skills, Lab agents, evals, and settings) with the cortex tool by passing op and optional input. " +
  "Activate the cortex skill when you need op names or input field lists. " +
  "Destructive ops (delete/clear) require explicit user approval. " +
  "When a cortex tool result has applied: false or status pending_user_confirmation, the change has NOT been applied yet — tell the user you prepared an Offer card and ask them to click Apply.";

/** Plain-prose, brace-free system prompt line added under `read-only` posture. */
export const CORTEX_READ_ONLY_SYSTEM_LINE =
  "You can inspect Cortex state (bots, triggers, runs, inbox, teams, workers, memory graph, MCP servers, skills, Lab agents, evals, and settings) with the cortex tool using read-only ops only.";

/** Options for {@link makeCortexChatTool}. */
export interface CortexChatToolOptions {
  readonly posture?: ToolPosture | undefined;
  readonly sessionId?: string | undefined;
}

const CORTEX_PARAM_DESCRIPTIONS: Readonly<Record<"op" | "input" | "offer", string>> = {
  op: "Op ID",
  input: "Op args",
  offer: "Offer only",
};

const CortexToolInput = Schema.Struct({
  op: Schema.String.annotations({
    description: CORTEX_PARAM_DESCRIPTIONS.op,
  }),
  input: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }).annotations({
      description: CORTEX_PARAM_DESCRIPTIONS.input,
    }),
  ),
  offer: Schema.optional(
    Schema.Boolean.annotations({
      description: CORTEX_PARAM_DESCRIPTIONS.offer,
    }),
  ),
});

/** Standard Levenshtein edit distance (case-insensitive) for deterministic op-name healing. */
export function levenshteinDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;

  let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  let curr = new Array<number>(right.length + 1);

  for (let i = 1; i <= left.length; i++) {
    curr[0] = i;
    const chLeft = left.charCodeAt(i - 1);
    for (let j = 1; j <= right.length; j++) {
      const cost = chLeft === right.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[right.length]!;
}

/** Return the top-N closest valid `op` IDs sorted by Levenshtein distance, then alphabetically. */
export function closestOpIds(
  query: string,
  candidates: readonly string[],
  limit = 3,
): readonly string[] {
  const trimmed = query.trim();
  return [...candidates]
    .map((id) => ({ id, dist: levenshteinDistance(trimmed, id) }))
    .sort((a, b) => (a.dist !== b.dist ? a.dist - b.dist : a.id.localeCompare(b.id)))
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.id);
}

/** Strip curly braces from error prose so local model templates never choke on raw schema dumps. */
function stripBraces(text: string): string {
  return text.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

/** Format a Schema decode failure as a single actionable plain-prose line. */
export function formatCortexSchemaError(opId: string, err: ParseResult.ParseError): string {
  const issues = cortexOpInputIssues(err);
  if (issues.length === 0) return `Invalid input for ${opId}: check required fields.`;
  const reasons = issues.map(({ path, message }) =>
    path ? `field "${path}" — ${stripBraces(message)}` : stripBraces(message),
  );
  return `Invalid input for ${opId}: ${reasons.join("; ")}`;
}

/** Find the corresponding list/get inspection op for a `not-found` resource hint. */
function listOpHintFor(opId: string, allowedOps: ReadonlySet<string>): string | undefined {
  const noun = opId.split(".")[0];
  if (!noun) return undefined;
  const listCandidate = `${noun}.list`;
  if (allowedOps.has(listCandidate)) return listCandidate;
  const getCandidate = `${noun}.get`;
  if (getCandidate !== opId && allowedOps.has(getCandidate)) return getCandidate;
  return undefined;
}

/** Format a `CortexOpError` with an actionable `*.list` hint on `not-found` / `not_found` errors. */
export function formatCortexOpError(
  opId: string,
  err: CortexOpError,
  allowedOps: ReadonlySet<string>,
): string {
  const base = stripBraces(err.message);
  const normCode = err.code.toLowerCase().replace(/_/g, "-");
  // On `worker.*`, `not-found` means the parent is unknown (a missing worker is `worker-not-found`).
  // `worker.list` needs that same parent, so pointing at it would be circular.
  if (opId.startsWith("worker.") && normCode === "not-found") {
    if (base.includes("autonomic.list")) {
      return base;
    }
    if (allowedOps.has("autonomic.list")) {
      return `${base} Call cortex with op "autonomic.list" to list valid Autonomic IDs (or use spawn-agents / spawn-agent for Chat sub-agents).`;
    }
    return base;
  }
  if (normCode === "not-found" || normCode === "worker-not-found") {
    const hintOp = listOpHintFor(opId, allowedOps);
    if (hintOp) {
      return `${base} Call cortex with op "${hintOp}" to list valid IDs.`;
    }
  }
  return base;
}

const CORTEX_ENVELOPE_KEYS: ReadonlySet<string> = new Set(["op", "input", "offer"]);

/**
 * Deterministically fold stray top-level operation fields into `input` when a model
 * passes flat args (e.g. `{"op":"autonomic.get","botId":"x"}`) without `input`.
 * If `args.input` is already present alongside stray top-level keys, returns an
 * explicit error hint so the model fixes the call shape.
 */
export function foldCortexToolArgs(
  rawArgs: Record<string, unknown>,
): { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  const stray: Record<string, unknown> = {};
  let hasStray = false;
  for (const [k, v] of Object.entries(rawArgs)) {
    if (CORTEX_ENVELOPE_KEYS.has(k) || v === undefined) continue;
    stray[k] = v;
    hasStray = true;
  }
  if (!hasStray) {
    return { ok: true, args: rawArgs };
  }
  if (rawArgs.input !== undefined) {
    return {
      ok: false,
      error: 'Wrap operation fields inside "input": { ... }',
    };
  }
  return {
    ok: true,
    args: {
      ...(rawArgs.op !== undefined ? { op: rawArgs.op } : {}),
      ...(rawArgs.offer !== undefined ? { offer: rawArgs.offer } : {}),
      input: stray,
    },
  };
}

/** Enrich direct mutating op results so models can distinguish applied writes from pending offers. */
function enrichDirectMutationResult(result: unknown): unknown {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    return {
      ...rec,
      applied: true,
      ...(Object.hasOwn(rec, "status") ? {} : { status: "applied" }),
    };
  }
  return { applied: true, status: "applied", result };
}

/** Build a concise, brace-free description (op IDs live on the `op` enum parameter). */
function buildToolDescription(isReadOnly: boolean): string {
  return isReadOnly
    ? "Inspect Cortex (read-only) via op and optional input."
    : "Inspect/manage Cortex via op and optional input.";
}

/** Whether an op is advertised and executable under `read-only` posture. */
export function isReadOnlyAllowedOp(op: AnyCortexOp): boolean {
  return op.effect === "read" || op.allowInReadOnly === true;
}

/**
 * Build the single registry-projected in-chat `cortex` tool.
 *
 * - Per-call `effectOf` looks up `getCortexOp(args.op)?.effect ?? "unknown"`.
 * - Under `read-only` posture, advertises only `effect === "read"` ops (plus explicit
 *   `allowInReadOnly` peer messaging ops) and denies unrelated write/destructive ops.
 * - Unknown ops, schema errors, and op failures fail via `ToolExecutionError` (never `{ ok: false }`).
 */
export function makeCortexChatTool(
  deps: CortexOpDeps,
  opts?: CortexChatToolOptions,
): DefinedTool {
  const posture: ToolPosture = opts?.posture ?? "auto";
  const isReadOnly = posture === "read-only";
  const advertisedOps = isReadOnly
    ? listCortexOps().filter(isReadOnlyAllowedOp)
    : listCortexOps();
  const advertisedIds = advertisedOps.map((op) => op.id);
  const advertisedSet = new Set<string>(advertisedIds);

  const tool = defineTool({
    name: CORTEX_TOOL_NAME,
    description: deps.callerBotId
      ? `${buildToolDescription(isReadOnly)} You may omit fromBotId; it defaults to the Bot you act for.`
      : buildToolDescription(isReadOnly),
    input: CortexToolInput,
    riskLevel: isReadOnly ? "low" : "medium",
    mutatesExternalState: !isReadOnly,
    effectOf: (args) => {
      const op = getCortexOp(String(args?.op ?? "").trim());
      if (!op) return "unknown";
      if (args?.offer === true && op.offerable === true) return "read";
      if (isReadOnly && op.allowInReadOnly === true) return "read";
      return op.effect;
    },
    handler: (args): Effect.Effect<unknown, ToolExecutionError> => {
      const opId = args.op.trim();
      const op = getCortexOp(opId);
      if (!op) {
        const suggestions = closestOpIds(opId, advertisedIds, 3);
        const hint =
          suggestions.length > 0
            ? ` Closest valid ops: ${suggestions.join(", ")}.`
            : "";
        return Effect.fail(
          new ToolExecutionError({
            message: `Unknown cortex op "${opId}".${hint}`,
            toolName: CORTEX_TOOL_NAME,
          }),
        );
      }

      if (args.offer === true) {
        if (op.offerable !== true) {
          return Effect.fail(
            new ToolExecutionError({
              message: `Op "${op.id}" is not offerable. Pass offer: true only for creation and configuration ops (such as autonomic.create, reflex.create, lab.save, or settings.update).`,
              toolName: CORTEX_TOOL_NAME,
            }),
          );
        }
        const rawInput = args.input ?? {};
        const decoded = decodeCortexOpInput(op, rawInput, deps.callerBotId);
        if (Either.isLeft(decoded)) {
          return Effect.fail(
            new ToolExecutionError({
              message: formatCortexSchemaError(op.id, decoded.left),
              toolName: CORTEX_TOOL_NAME,
            }),
          );
        }
        const validationError = op.validate?.(decoded.right);
        if (validationError) {
          return Effect.fail(
            new ToolExecutionError({
              message: stripBraces(validationError),
              toolName: CORTEX_TOOL_NAME,
            }),
          );
        }
        const validated =
          typeof decoded.right === "object" && decoded.right !== null && !Array.isArray(decoded.right)
            ? (decoded.right as Record<string, unknown>)
            : {};
        const offer = deps.offerStore
          ? deps.offerStore.propose({
              op,
              input: validated,
              ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
            })
          : buildOfferRecord({
              op,
              input: validated,
              ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
            });
        return Effect.succeed({
          applied: false,
          offered: true,
          status: "pending_user_confirmation",
          offerId: offer.offerId,
          opId: offer.opId,
          summary: offer.summary,
          message:
            "NOT YET APPLIED — presented an interactive Offer card awaiting user confirmation. Tell the user you prepared this change and ask them to click Apply; do NOT claim it has already been applied.",
        });
      }

      if (isReadOnly && !isReadOnlyAllowedOp(op)) {
        return Effect.fail(
          new ToolExecutionError({
            message: `Op "${op.id}" has effect "${op.effect}" and is denied under read-only posture. Use a read-only op instead.`,
            toolName: CORTEX_TOOL_NAME,
          }),
        );
      }

      const rawInput = args.input ?? {};
      const decoded = decodeCortexOpInput(op, rawInput, deps.callerBotId);
      if (Either.isLeft(decoded)) {
        return Effect.fail(
          new ToolExecutionError({
            message: formatCortexSchemaError(op.id, decoded.left),
            toolName: CORTEX_TOOL_NAME,
          }),
        );
      }
      const validationError = op.validate?.(decoded.right);
      if (validationError) {
        return Effect.fail(
          new ToolExecutionError({
            message: stripBraces(validationError),
            toolName: CORTEX_TOOL_NAME,
          }),
        );
      }

      return op.run(deps, decoded.right).pipe(
        Effect.map((result) => (op.effect === "read" ? result : enrichDirectMutationResult(result))),
        Effect.mapError(
          (err) =>
            new ToolExecutionError({
              message: formatCortexOpError(op.id, err, advertisedSet),
              toolName: CORTEX_TOOL_NAME,
              cause: err,
            }),
        ),
      );
    },
  });

  // Advertise the posture-filtered closed op enum on the wire schema while allowing
  // unknown strings to reach the handler for deterministic Levenshtein healing.
  // Wrap `tool.handler` to fold flat top-level keys into `input` before `defineTool`'s
  // `Schema.Struct` decoder strips excess properties.
  return {
    ...tool,
    handler: (rawArgs: Record<string, unknown>) => {
      const folded = foldCortexToolArgs(rawArgs);
      if (!folded.ok) {
        return Effect.fail(
          new ToolExecutionError({
            message: folded.error,
            toolName: CORTEX_TOOL_NAME,
          }),
        );
      }
      return tool.handler(folded.args);
    },
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const description =
          p.name === "op" || p.name === "input" || p.name === "offer"
            ? CORTEX_PARAM_DESCRIPTIONS[p.name]
            : p.description;
        return p.name === "op"
          ? { ...p, description, enum: [...advertisedIds] }
          : { ...p, description };
      }),
    },
  };
}
