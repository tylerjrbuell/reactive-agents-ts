/**
 * Thin HTTP router for Cortex UI Trust Rules management (`/api/trust/*`).
 * Delegates 100% to the shared `trust.*` `CortexOp` handlers so HTTP, External
 * MCP, CLI, and UI never drift.
 */
import { Elysia, t } from "elysia";
import { Effect } from "effect";
import { getCortexOp } from "../ops/registry.js";
import type { CortexOpDeps } from "../ops/types.js";

const runOp = async (
  deps: CortexOpDeps,
  opId: string,
  input: unknown,
  set: { status?: number | string },
): Promise<unknown> => {
  const op = getCortexOp(opId);
  if (!op) {
    set.status = 500;
    return { error: `Operation ${opId} is not registered` };
  }
  const result = await Effect.runPromise(
    op.run(deps, input).pipe(
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catchTag("CortexOpError", (err) =>
        Effect.succeed({
          ok: false as const,
          status: err.protocolInvalidParams ? 400 : 422,
          error: err.message,
          code: err.code,
        }),
      ),
    ),
  );
  if (!result.ok) {
    set.status = result.status;
    return { error: result.error, code: result.code };
  }
  return result.data;
};

/** Mount `/api/trust/*` routes backed directly by `trust.*` `CortexOp`s. */
export const trustRouter = (deps: CortexOpDeps) =>
  new Elysia({ prefix: "/api/trust" })
    .get(
      "/grants",
      async ({ query, set }) =>
        runOp(
          deps,
          "trust.list",
          {
            ...(query.scope ? { scope: query.scope } : {}),
            ...(query.scopeOwnerId ? { scopeOwnerId: query.scopeOwnerId } : {}),
            ...(query.workspaceRoot ? { workspaceRoot: query.workspaceRoot } : {}),
            ...(query.target ? { target: query.target } : {}),
            ...(query.includeExpired === "true" ? { includeExpired: true } : {}),
            ...(query.includeRevoked === "true" ? { includeRevoked: true } : {}),
          },
          set,
        ),
      {
        query: t.Object({
          scope: t.Optional(t.String()),
          scopeOwnerId: t.Optional(t.String()),
          workspaceRoot: t.Optional(t.String()),
          target: t.Optional(t.String()),
          includeExpired: t.Optional(t.String()),
          includeRevoked: t.Optional(t.String()),
        }),
      },
    )
    .post(
      "/grants",
      async ({ body, set }) => runOp(deps, "trust.grant", body, set),
      {
        body: t.Object({
          scope: t.Union([
            t.Literal("session"),
            t.Literal("bot"),
            t.Literal("workspace"),
            t.Literal("global"),
          ]),
          scopeOwnerId: t.String(),
          workspaceRoot: t.Optional(t.String()),
          target: t.String(),
          effectCeiling: t.Optional(t.Union([t.Literal("read"), t.Literal("write")])),
          annotationsHash: t.Optional(t.String()),
          mcpTrustMode: t.Optional(
            t.Union([
              t.Literal("ask"),
              t.Literal("trust-hints"),
              t.Literal("read-only-server"),
              t.Literal("trust-all"),
            ]),
          ),
          expiresAt: t.Optional(t.Number()),
          ttlMs: t.Optional(t.Number()),
          maxCalls: t.Optional(t.Number()),
          maxCost: t.Optional(t.Number()),
          reason: t.Optional(t.String()),
        }),
      },
    )
    .delete(
      "/grants/:id",
      async ({ params, query, set }) =>
        runOp(
          deps,
          "trust.revoke",
          { id: params.id, ...(query.reason ? { reason: query.reason } : {}) },
          set,
        ),
      {
        params: t.Object({ id: t.String() }),
        query: t.Object({ reason: t.Optional(t.String()) }),
      },
    )
    .post(
      "/check",
      async ({ body, set }) => runOp(deps, "trust.check", body, set),
      {
        body: t.Object({
          toolName: t.String(),
          args: t.Optional(t.Record(t.String(), t.Unknown())),
          effect: t.Optional(
            t.Union([
              t.Literal("read"),
              t.Literal("write"),
              t.Literal("destructive"),
              t.Literal("unknown"),
            ]),
          ),
          posture: t.Optional(t.String()),
          sessionId: t.Optional(t.String()),
          agentId: t.Optional(t.String()),
          botId: t.Optional(t.String()),
          workspaceRoot: t.Optional(t.String()),
          mcpServer: t.Optional(t.String()),
          annotations: t.Optional(
            t.Object({
              readOnlyHint: t.Optional(t.Boolean()),
              destructiveHint: t.Optional(t.Boolean()),
              openWorldHint: t.Optional(t.Boolean()),
              idempotentHint: t.Optional(t.Boolean()),
            }),
          ),
          annotationsHash: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/workspaces",
      async ({ query, set }) =>
        runOp(
          deps,
          "trust.workspace.list",
          {
            ...(query.includeExpired === "true" ? { includeExpired: true } : {}),
            ...(query.includeRevoked === "true" ? { includeRevoked: true } : {}),
          },
          set,
        ),
      {
        query: t.Object({
          includeExpired: t.Optional(t.String()),
          includeRevoked: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/workspaces/check",
      async ({ query, set }) =>
        runOp(
          deps,
          "trust.workspace.check",
          {
            path: query.path,
            ...(query.sessionId ? { sessionId: query.sessionId } : {}),
          },
          set,
        ),
      {
        query: t.Object({
          path: t.String(),
          sessionId: t.Optional(t.String()),
        }),
      },
    )
    .post(
      "/workspaces",
      async ({ body, set }) => runOp(deps, "trust.workspace.grant", body, set),
      {
        body: t.Object({
          path: t.String(),
          sessionId: t.Optional(t.String()),
          sessionOnly: t.Optional(t.Boolean()),
          reason: t.Optional(t.String()),
        }),
      },
    )
    .delete(
      "/workspaces",
      async ({ query, set }) =>
        runOp(
          deps,
          "trust.workspace.revoke",
          {
            pathOrId: query.pathOrId,
            ...(query.reason ? { reason: query.reason } : {}),
          },
          set,
        ),
      {
        query: t.Object({
          pathOrId: t.String(),
          reason: t.Optional(t.String()),
        }),
      },
    );
