import { Elysia, t } from "elysia";
import { getCapabilityManifest } from "@reactive-agents/runtime";
import type { CortexDb } from "../db/toolset-queries.js";
import { listPrompts } from "../db/prompt-queries.js";
import { listMcpServers } from "../db/mcp-queries.js";
import { listVariables } from "../db/variable-queries.js";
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
import { promptVariableNotes, variableRefsOf } from "../services/variable-usage.js";
import { rewriteTokens } from "../services/resolve-template.js";
import { bundleIsEmpty, bundleReferenced, planImportedContent, renameMapOf, variablesBlock } from "../services/variable-transfer.js";
import { VariableChoicesBody, choicesOfBody } from "./variable-choices.js";

const collisionSchema = t.Optional(t.Union([t.Literal("skip"), t.Literal("rename"), t.Literal("overwrite")]));

/** Body of both import routes. The size cap is `parsePromptFile`'s, so an oversize file gets a clear reason. `variables` = choices for the file's variables. */
const importBody = t.Object({ text: t.String(), collision: collisionSchema, variables: t.Optional(VariableChoicesBody) });

/** Body of the export routes: the prompts to export (all when absent) and whether to bundle the globals they reference. */
const exportBody = t.Object({ ids: t.Optional(t.Array(t.Number(), { maxItems: 5000 })), includeVariables: t.Optional(t.Boolean()) });

/**
 * Export and import of saved prompts (`services/prompt-file.ts`, `prompt-import.ts`):
 * - `POST /api/prompts/export` `{ ids?, includeVariables? }` -> the prompt file (every prompt when `ids` is absent).
 *   With `includeVariables` the file also carries `variables`: the non-secret globals the prompts reference
 *   plus the NAMES of referenced secrets (never a value).
 * - `POST /api/prompts/import/preview` `{ text, collision?, variables? }` -> `{ plan, problems, variables? }`, changes nothing.
 * - `POST /api/prompts/import` `{ text, collision?, variables? }` -> `{ outcome, plan, problems, variables? }`; the same plan,
 *   applied in one transaction together with the variables plan.
 * `variables` in the response is the variables plan (`variable-transfer.ts`), present when the file bundles
 * variables or its prompts reference any. A file that cannot be read is 422 `{ error, reason }`; `collision` defaults to `skip`.
 */
export const promptTransferRouter = (db: CortexDb) => {
  const read = (text: string, collision: CollisionStrategy, choices: ReturnType<typeof choicesOfBody>) => {
    const parsed = parsePromptFile(text);
    if (!parsed.ok) return parsed;
    const have = importAvailability(db, {
      strategies: new Set(getCapabilityManifest().strategies.map((s) => s.name)),
      providers: new Set(listProviders().map((p) => p.id)),
    });
    const vars = planImportedContent(db, { block: parsed.variables, content: parsed.prompts.map((p) => p.body), choices });
    // A rename or map choice makes the imported prompts follow the variable's new name.
    const entries = vars ? parsed.prompts.map((p) => ({ ...p, body: rewriteTokens(p.body, renameMapOf(vars.plan)) })) : parsed.prompts;
    const plan: PromptImportPlan = planPromptImport(listPrompts(db), entries, collision, have);
    return { ok: true as const, plan, problems: parsed.problems, vars };
  };

  // No prefix of its own: `promptRouter` mounts it under `/api/prompts`.
  return new Elysia()
    .post(
      "/export",
      ({ body }) => {
        const wanted = body.ids === undefined ? undefined : new Set(body.ids);
        const rows = listPrompts(db).filter((p) => wanted === undefined || wanted.has(p.id));
        const names = new Map(listMcpServers(db).map((s) => [s.server_id, s.name]));
        const bundle = body.includeVariables === true ? bundleReferenced(listVariables(db), variableRefsOf(rows.map((p) => p.body))) : undefined;
        return promptsToFile(rows, {
          serverName: (id) => names.get(id),
          ...(bundle && !bundleIsEmpty(bundle) ? { variables: variablesBlock(bundle) } : {}),
        });
      },
      { body: exportBody },
    )
    // Beside the file: the notes about the globals the same selection references.
    .post(
      "/export/variables",
      ({ body }) => {
        const wanted = body.ids === undefined ? undefined : new Set(body.ids);
        const rows = listPrompts(db).filter((p) => wanted === undefined || wanted.has(p.id));
        return { notes: promptVariableNotes(rows, globalsSnapshot(db)) };
      },
      { body: exportBody },
    )
    .post(
      "/import/preview",
      ({ body, set }) => {
        const r = read(body.text, body.collision ?? "skip", choicesOfBody(body.variables));
        if (!r.ok) {
          set.status = 422;
          return { error: r.message, reason: r.reason, ...(r.problems ? { problems: r.problems } : {}) };
        }
        return { plan: r.plan, problems: r.problems, ...(r.vars ? { variables: r.vars.plan, variableProblems: r.vars.problems } : {}) };
      },
      { body: importBody },
    )
    .post(
      "/import",
      ({ body, set }) => {
        const r = read(body.text, body.collision ?? "skip", choicesOfBody(body.variables));
        if (!r.ok) {
          set.status = 422;
          return { error: r.message, reason: r.reason, ...(r.problems ? { problems: r.problems } : {}) };
        }
        const outcome = applyPromptImport(db, r.plan, r.vars?.plan);
        if (!outcome.ok) {
          set.status = 500;
          return { error: `Import failed, nothing was changed: ${outcome.error}`, reason: "apply-failed" };
        }
        return { outcome, plan: r.plan, problems: r.problems, ...(r.vars ? { variables: r.vars.plan, variableProblems: r.vars.problems } : {}) };
      },
      { body: importBody },
    );
};
