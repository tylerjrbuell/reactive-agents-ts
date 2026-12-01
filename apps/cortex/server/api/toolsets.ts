import { Elysia, t } from "elysia";
import {
  deleteToolset,
  getToolset,
  insertToolset,
  listToolsets,
  updateToolset,
  validateToolsetInput,
  type CortexDb,
} from "../db/toolset-queries.js";
import { listMcpServerInfos } from "../db/mcp-queries.js";

const bodySchema = t.Object({
  name: t.String(),
  tools: t.Optional(t.Array(t.String())),
  mcpServerIds: t.Optional(t.Array(t.String())),
});

/**
 * Custom toolsets CRUD (`/api/toolsets`). Built-in aliases stay on `GET /api/tools/toolsets`; each
 * row here carries `custom: true` so a client can tell the two apart when it merges them.
 */
export const toolsetRouter = (db: CortexDb) =>
  new Elysia({ prefix: "/api/toolsets" })
    .get("/", () => listToolsets(db).map((r) => ({ ...r, custom: true as const })))
    .post(
      "/",
      ({ body, set }) => {
        const v = validateToolsetInput(body, listToolsets(db).map((r) => r.name), listMcpServerInfos(db));
        if (!v.ok) {
          set.status = 400;
          return { error: v.error };
        }
        return { id: insertToolset(db, v), warnings: v.warnings };
      },
      { body: bodySchema },
    )
    .patch(
      "/:id",
      ({ params, body, set }) => {
        const id = Number(params.id);
        if (!Number.isInteger(id) || getToolset(db, id) === null) {
          set.status = 404;
          return { error: "toolset not found" };
        }
        const v = validateToolsetInput(body, listToolsets(db).filter((r) => r.id !== id).map((r) => r.name), listMcpServerInfos(db));
        if (!v.ok) {
          set.status = 400;
          return { error: v.error };
        }
        updateToolset(db, id, {
          name: v.name,
          ...(body.tools !== undefined ? { tools: v.tools } : {}),
          ...(body.mcpServerIds !== undefined ? { mcpServerIds: v.mcpServerIds } : {}),
        });
        return { ok: true, warnings: v.warnings };
      },
      { body: bodySchema },
    )
    .delete("/:id", ({ params, set }) => {
      if (!deleteToolset(db, Number(params.id))) {
        set.status = 404;
        return { error: "toolset not found" };
      }
      return { ok: true };
    });
