import { Elysia, t } from "elysia";
import type { Database } from "bun:sqlite";
import { insertPrompt, listPrompts, updatePrompt, deletePrompt, recordPromptUse } from "../db/prompt-queries.js";
import { promptTransferRouter } from "./prompts-transfer.js";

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
        const id = insertPrompt(db, {
          name: body.name,
          body: body.body.trim(),
          type: body.type,
          tags: body.tags,
          attachments: body.attachments,
        });
        return { id };
      },
      {
        body: t.Object({
          name: t.Optional(t.String()),
          body: t.String(),
          type: promptTypeSchema,
          tags: t.Optional(t.Array(t.String())),
          attachments: attachmentsSchema,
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
        updatePrompt(db, id, {
          name: body.name,
          body: body.body.trim(),
          type: body.type,
          tags: body.tags,
          attachments: body.attachments,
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
