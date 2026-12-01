import { Elysia, t } from "elysia";
import { BUILTIN_VARIABLE_NAMES, builtinValues, systemTimezone } from "../services/builtin-variables.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { createVariable, editVariable, listVariableViews, removeVariable } from "../services/global-variables.js";
import { variableUsage } from "../services/variable-usage.js";

const bodySchema = t.Object({
  name: t.Optional(t.String()),
  type: t.Optional(t.String()),
  // A secret's value is accepted here and never returned.
  value: t.Optional(t.Union([t.String(), t.Number()])),
  description: t.Optional(t.String()),
  enumValues: t.Optional(t.Array(t.String())),
  secret: t.Optional(t.Boolean()),
  scope: t.Optional(t.String()),
});

/**
 * Global variables CRUD (`/api/variables`). A secret is write-only: responses carry `secret: true, set`
 * and never a value. Each row also reports `usage` (saved agents and prompts that reference its token).
 */
export const variablesRouter = (db: CortexDb) =>
  new Elysia({ prefix: "/api/variables" })
    .get("/", () => {
      const usage = variableUsage(db);
      return listVariableViews(db).map((v) => ({
        ...v,
        // A secret is referenced as {{secret.NAME}}.
        usage: usage.get(v.secret ? `secret.${v.name}` : v.name) ?? { agents: 0, prompts: 0 },
      }));
    })
    /** Built-in names with their current value (for the Variables tab and the editor's "available" list). */
    .get("/builtins", () => {
      const values = builtinValues({ now: new Date() });
      return { timezone: systemTimezone(), builtins: BUILTIN_VARIABLE_NAMES.map((name) => ({ name, value: values[name] ?? null })) };
    })
    .post(
      "/",
      ({ body, set }) => {
        const r = createVariable(db, body);
        if (!r.ok) {
          set.status = r.status;
          return { error: r.error };
        }
        return { id: r.id, variable: r.view };
      },
      { body: bodySchema },
    )
    .patch(
      "/:id",
      ({ params, body, set }) => {
        const r = editVariable(db, Number(params.id), body);
        if (!r.ok) {
          set.status = r.status;
          return { error: r.error };
        }
        return { ok: true, variable: r.view };
      },
      { body: bodySchema },
    )
    .delete("/:id", ({ params, set }) => {
      if (!removeVariable(db, Number(params.id))) {
        set.status = 404;
        return { error: "variable not found" };
      }
      return { ok: true };
    });
