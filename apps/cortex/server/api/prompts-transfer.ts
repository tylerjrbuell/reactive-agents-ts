import { Elysia, t } from "elysia";
import { getCapabilityManifest } from "@reactive-agents/runtime";
import type { CortexDb } from "../db/toolset-queries.js";
import { listPrompts } from "../db/prompt-queries.js";
import { listMcpServers } from "../db/mcp-queries.js";
import { parsePromptFile, promptsToFile } from "../services/prompt-file.js";
import {
  applyPromptImport,
  importAvailability,
  planPromptImport,
  type CollisionStrategy,
  type PromptImportPlan,
} from "../services/prompt-import.js";
import { listProviders } from "./models.js";
import { globalsSnapshot } from "../services/global-variables.js";
import { promptVariableNotes } from "../services/variable-usage.js";

const collisionSchema = t.Optional(t.Union([t.Literal("skip"), t.Literal("rename"), t.Literal("overwrite")]));

/** Body of both import routes. The size cap is `parsePromptFile`'s, so an oversize file gets a clear reason. */
const importBody = t.Object({ text: t.String(), collision: collisionSchema });

/**
 * Export and import of saved prompts (`services/prompt-file.ts`, `prompt-import.ts`):
 * - `POST /api/prompts/export` `{ ids? }` -> the prompt file (every prompt when `ids` is absent).
 * - `POST /api/prompts/import/preview` `{ text, collision? }` -> `{ plan, problems }`, changes nothing.
 * - `POST /api/prompts/import` `{ text, collision? }` -> `{ outcome, plan, problems }`; the same plan, applied in one transaction.
 * A file that cannot be read is 422 `{ error, reason }`; `collision` defaults to `skip`.
 */
export const promptTransferRouter = (db: CortexDb) => {
  const read = (text: string, collision: CollisionStrategy) => {
    const parsed = parsePromptFile(text);
    if (!parsed.ok) return parsed;
    const have = importAvailability(db, {
      strategies: new Set(getCapabilityManifest().strategies.map((s) => s.name)),
      providers: new Set(listProviders().map((p) => p.id)),
    });
    const plan: PromptImportPlan = planPromptImport(listPrompts(db), parsed.prompts, collision, have);
    return { ok: true as const, plan, problems: parsed.problems };
  };

  // No prefix of its own: `promptRouter` mounts it under `/api/prompts`.
  return new Elysia()
    .post(
      "/export",
      ({ body }) => {
        const wanted = body.ids === undefined ? undefined : new Set(body.ids);
        const rows = listPrompts(db).filter((p) => wanted === undefined || wanted.has(p.id));
        const names = new Map(listMcpServers(db).map((s) => [s.server_id, s.name]));
        return promptsToFile(rows, { serverName: (id) => names.get(id) });
      },
      { body: t.Object({ ids: t.Optional(t.Array(t.Number(), { maxItems: 5000 })) }) },
    )
    // Beside the file (its format is unchanged): global variables the same selection references.
    .post(
      "/export/variables",
      ({ body }) => {
        const wanted = body.ids === undefined ? undefined : new Set(body.ids);
        const rows = listPrompts(db).filter((p) => wanted === undefined || wanted.has(p.id));
        return { notes: promptVariableNotes(rows, globalsSnapshot(db)) };
      },
      { body: t.Object({ ids: t.Optional(t.Array(t.Number(), { maxItems: 5000 })) }) },
    )
    .post(
      "/import/preview",
      ({ body, set }) => {
        const r = read(body.text, body.collision ?? "skip");
        if (!r.ok) {
          set.status = 422;
          return { error: r.message, reason: r.reason, ...(r.problems ? { problems: r.problems } : {}) };
        }
        return { plan: r.plan, problems: r.problems };
      },
      { body: importBody },
    )
    .post(
      "/import",
      ({ body, set }) => {
        const r = read(body.text, body.collision ?? "skip");
        if (!r.ok) {
          set.status = 422;
          return { error: r.message, reason: r.reason, ...(r.problems ? { problems: r.problems } : {}) };
        }
        const outcome = applyPromptImport(db, r.plan);
        if (!outcome.ok) {
          set.status = 500;
          return { error: `Import failed, nothing was changed: ${outcome.error}`, reason: "apply-failed" };
        }
        return { outcome, plan: r.plan, problems: r.problems };
      },
      { body: importBody },
    );
};
