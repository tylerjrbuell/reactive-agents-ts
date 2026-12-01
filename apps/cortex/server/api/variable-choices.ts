import { t, type Static } from "elysia";
import type { VariableChoices, VariableDecision } from "../services/variable-transfer.js";

const ACTIONS = new Set(["create", "skip", "keep", "overwrite", "rename"]);

/**
 * The importer's choices for the variables of an import, as the routes take them: a default for name
 * collisions and per-variable decisions by name. Shared by the prompt, agent and variables imports so a
 * choice means the same everywhere.
 */
export const VariableChoicesBody = t.Object({
  collision: t.Optional(t.Union([t.Literal("keep"), t.Literal("overwrite"), t.Literal("rename")])),
  byName: t.Optional(
    t.Record(
      t.String({ maxLength: 200 }),
      t.Object({ action: t.Union([t.Literal("create"), t.Literal("skip"), t.Literal("keep"), t.Literal("overwrite"), t.Literal("rename"), t.Literal("map")]), to: t.Optional(t.String({ maxLength: 200 })) }),
      { maxProperties: 1000 },
    ),
  ),
});

/** The body's choices as {@link VariableChoices} (a `Map`, so a hostile name such as `__proto__` is just data). */
export function choicesOfBody(body: Static<typeof VariableChoicesBody> | undefined): VariableChoices {
  if (body === undefined) return {};
  const byName = new Map<string, VariableDecision>();
  for (const [name, d] of Object.entries(body.byName ?? {})) {
    if (d.action === "map") {
      if (typeof d.to === "string" && d.to !== "") byName.set(name, { action: "map", to: d.to });
    } else if (ACTIONS.has(d.action)) byName.set(name, { action: d.action });
  }
  return { ...(body.collision ? { collision: body.collision } : {}), ...(byName.size > 0 ? { byName } : {}) };
}
