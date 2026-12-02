import { Elysia, t } from "elysia";
import type { Database } from "bun:sqlite";
import { insertPrompt, listPrompts, updatePrompt, deletePrompt, recordPromptUse } from "../db/prompt-queries.js";
import { promptTransferRouter } from "./prompts-transfer.js";
import { cleanSnapshot, type PromptSnapshot } from "../services/prompt-snapshot.js";

const promptTypeSchema = t.Optional(
  t.Union([t.Literal("system"), t.Literal("persona"), t.Literal("task"), t.Literal("snippet")]),
);

const attachmentsSchema = t.Optional(
  t.Object({
    tools: t.Optional(t.Array(t.String())),
    mcpServerIds: t.Optional(t.Array(t.String())),
    strategy: t.Optional(t.String()),
    provider: t.Optional(t.String()),
    model: t.Optional(t.String()),
    workspace: t.Optional(t.String()),
    skills: t.Optional(t.Object({ paths: t.Optional(t.Array(t.String())), activate: t.Optional(t.Array(t.String())) })),
  }),
);

/**
 * A chat snapshot: config is free-form here (it is the chat session's own config; the cleaner in
 * `prompt-snapshot.ts` sweeps secrets and bounds size), `runAs` is validated again by the cleaner.
 */
const snapshotSchema = t.Optional(
  t.Nullable(t.Object({ config: t.Optional(t.Record(t.String(), t.Unknown())), runAs: t.Optional(t.Record(t.String(), t.Unknown())) })),
);

type SnapshotBody = { config?: Record<string, unknown> | undefined; runAs?: Record<string, unknown> | undefined } | null | undefined;

/** The snapshot to store (`undefined` = none sent), the paths dropped as secrets, or why it was refused. */
function checkedSnapshot(body: SnapshotBody): { ok: true; snapshot: PromptSnapshot | null | undefined; dropped: readonly string[] } | { ok: false; error: string } {
  if (body === undefined) return { ok: true, snapshot: undefined, dropped: [] };
  if (body === null) return { ok: true, snapshot: null, dropped: [] };
  const r = cleanSnapshot(body);
  return r.ok ? { ok: true, snapshot: r.snapshot, dropped: r.dropped } : r;
}

export const promptRouter = (db: Database) =>
  new Elysia({ prefix: "/api/prompts" })
    // Export / import of the library (`prompts-transfer.ts`).
    .use(promptTransferRouter(db))
    .get("/", () => listPrompts(db))
    .post(
      "/",
      ({ body, set }) => {
        if (!body.body.trim()) {
          set.status = 400;
          return { error: "body is required" };
        }
        const snap = checkedSnapshot(body.snapshot);
        if (!snap.ok) {
          set.status = 413;
          return { error: snap.error };
        }
        const id = insertPrompt(db, {
          name: body.name,
          body: body.body.trim(),
          type: body.type,
          tags: body.tags,
          attachments: body.attachments,
          snapshot: snap.snapshot,
        });
        return { id, droppedSecrets: snap.dropped };
      },
      {
        body: t.Object({
          name: t.Optional(t.String()),
          body: t.String(),
          type: promptTypeSchema,
          tags: t.Optional(t.Array(t.String())),
          attachments: attachmentsSchema,
          snapshot: snapshotSchema,
        }),
      },
    )
    .patch(
      "/:id",
      ({ params, body, set }) => {
        const id = Number(params.id);
        if (isNaN(id) || !body.body.trim()) {
          set.status = 400;
          return { error: "invalid request" };
        }
        const snap = checkedSnapshot(body.snapshot);
        if (!snap.ok) {
          set.status = 413;
          return { error: snap.error };
        }
        updatePrompt(db, id, {
          name: body.name,
          body: body.body.trim(),
          type: body.type,
          tags: body.tags,
          attachments: body.attachments,
          snapshot: snap.snapshot,
        });
        return { ok: true };
      },
      {
        body: t.Object({
          name: t.Optional(t.String()),
          body: t.String(),
          type: promptTypeSchema,
          tags: t.Optional(t.Array(t.String())),
          attachments: attachmentsSchema,
          snapshot: snapshotSchema,
        }),
      },
    )
    .post("/:id/use", ({ params, set }) => {
      const id = Number(params.id);
      if (!Number.isInteger(id)) {
        set.status = 400;
        return { error: "invalid id" };
      }
      recordPromptUse(db, id);
      return { ok: true };
    })
    .delete("/:id",({ params }) => {
      deletePrompt(db, Number(params.id));
      return { ok: true };
    });
