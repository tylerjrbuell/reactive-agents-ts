/**
 * Memory studio API. Every read and write goes through the framework's
 * `agent.memory()` facade & `@reactive-agents/memory` (`services/memory-inspector.ts`
 * + `services/memory-tidy-service.ts`); this router never opens a memory database itself.
 *
 *   GET    /api/memory/agents                       agents with a memory database
 *   GET    /api/memory/:agentId?runId=              semantic / procedural / episodic (runId: what that run wrote)
 *   GET    /api/memory/:agentId/search?q=&runId=    full-text search over semantic memory
 *   PATCH  /api/memory/:agentId/semantic/:id        edit content, summary, importance, verified, tags
 *   DELETE /api/memory/:agentId                     clear all facts + workflows (`inspector.clearAll`)
 *   DELETE /api/memory/:agentId/semantic/:id
 *   POST   /api/memory/:agentId/entries/:id/pin     pin/unpin semantic entry (`setPinned`)
 *   POST   /api/memory/:agentId/tidy                zero-token Tier-0 `tidyMemory` (dryRun or live)
 *   GET    /api/memory/:agentId/tidy-schedule       per-bot scheduled tidy config
 *   PUT    /api/memory/:agentId/tidy-schedule       update per-bot scheduled tidy config
 *   GET    /api/memory/:agentId/graph?startId=&depth=2  Zettelkasten nodes + typed edges
 *   POST   /api/memory/:agentId/links               add Zettelkasten link
 *   DELETE /api/memory/:agentId/links               delete Zettelkasten link
 *   PATCH  /api/memory/:agentId/procedural/:id      edit name, description, pattern, tags
 *   DELETE /api/memory/:agentId/procedural/:id
 */
import { Elysia, t } from "elysia";
import type { Database } from "bun:sqlite";
import type { MemoryTidyPolicy } from "@reactive-agents/memory";
import { memoryAgentRows } from "../db/memory-agent-queries.js";
import { agentIdsWithMemory, type MemoryInspector, type MemoryResult } from "../services/memory-inspector.js";
import {
  getTidySchedule,
  normalizeLinkType,
  recordTidyScheduleRun,
  upsertTidySchedule,
} from "../services/memory-tidy-service.js";
import { emitResourceChanged } from "../services/resource-events.js";

/** Status for a failed memory call: unknown agent or id → 404, anything else → 500. */
function sendResult<A>(r: MemoryResult<A>, set: { status?: number | string }): A | { error: string } {
  if (r.ok) return r.value;
  set.status = r.reason === "missing" ? 404 : 500;
  return { error: r.error };
}

const SemanticPatchBody = t.Object({
  content: t.Optional(t.String({ minLength: 1 })),
  summary: t.Optional(t.String()),
  importance: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
  verified: t.Optional(t.Boolean()),
  tags: t.Optional(t.Array(t.String())),
});

const ProceduralPatchBody = t.Object({
  name: t.Optional(t.String({ minLength: 1 })),
  description: t.Optional(t.String()),
  pattern: t.Optional(t.String()),
  tags: t.Optional(t.Array(t.String())),
});

const PinEntryBody = t.Object({
  pinned: t.Boolean(),
});

const TidyPolicyBody = t.Object({
  maxSemanticEntries: t.Optional(t.Number({ minimum: 1 })),
  maxEpisodicEntries: t.Optional(t.Number({ minimum: 1 })),
  episodicRetentionDays: t.Optional(t.Number({ minimum: 1 })),
  staleSemanticDays: t.Optional(t.Number({ minimum: 1 })),
  deduplicate: t.Optional(t.Boolean()),
  scrubPoison: t.Optional(t.Boolean()),
  cleanOrphanLinks: t.Optional(t.Boolean()),
  dryRun: t.Optional(t.Boolean()),
});

const TidyRequestBody = t.Optional(
  t.Object({
    policy: t.Optional(TidyPolicyBody),
    dryRun: t.Optional(t.Boolean()),
  }),
);

const TidyScheduleBody = t.Object({
  enabled: t.Optional(t.Boolean()),
  cadence: t.Optional(t.Union([t.Literal("daily"), t.Literal("weekly"), t.Literal("manual")])),
  maxSemanticEntries: t.Optional(t.Number({ minimum: 10, maximum: 10000 })),
  episodicRetentionDays: t.Optional(t.Number({ minimum: 1, maximum: 3650 })),
  scrubPoison: t.Optional(t.Boolean()),
});

const AddLinkBody = t.Object({
  source: t.String({ minLength: 1 }),
  target: t.String({ minLength: 1 }),
  type: t.Optional(t.String()),
  strength: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
});

const DeleteLinkBody = t.Optional(
  t.Object({
    source: t.String({ minLength: 1 }),
    target: t.String({ minLength: 1 }),
  }),
);

/** Router over one {@link MemoryInspector}; `db` (cortex.db) labels agents and stores tidy schedules. */
export const memoryRouter = (inspector: MemoryInspector, db: Database) =>
  new Elysia({ prefix: "/api/memory" })
    .get("/agents", () => ({ agents: memoryAgentRows(db, agentIdsWithMemory()) }))
    .get(
      "/:agentId",
      async ({ params, query, set }) =>
        sendResult(await inspector.list(params.agentId, query.runId ? { runId: query.runId } : {}), set),
      { query: t.Object({ runId: t.Optional(t.String()) }) },
    )
    .get(
      "/:agentId/search",
      async ({ params, query, set }) => {
        const q = query.q.trim();
        if (q === "") return { results: [] };
        const r = await inspector.search(params.agentId, q, {
          ...(query.runId ? { runId: query.runId } : {}),
          ...(query.limit ? { limit: Math.min(200, Math.max(1, Number(query.limit) || 50)) } : {}),
        });
        return r.ok ? { results: r.value } : sendResult(r, set);
      },
      { query: t.Object({ q: t.String(), runId: t.Optional(t.String()), limit: t.Optional(t.String()) }) },
    )
    .post(
      "/:agentId/entries/:id/pin",
      async ({ params, body, set }) => {
        const r = await inspector.setPinned(params.agentId, params.id, body.pinned);
        if (r.ok) {
          emitResourceChanged("memory", body.pinned ? "pin" : "unpin", params.id);
        }
        return sendResult(r, set);
      },
      { body: PinEntryBody },
    )
    .post(
      "/:agentId/tidy",
      async ({ params, body, set }) => {
        const schedule = getTidySchedule(db, params.agentId);
        const policy: MemoryTidyPolicy = {
          maxSemanticEntries: body?.policy?.maxSemanticEntries ?? schedule.maxSemanticEntries,
          episodicRetentionDays: body?.policy?.episodicRetentionDays ?? schedule.episodicRetentionDays,
          scrubPoison: body?.policy?.scrubPoison ?? schedule.scrubPoison,
          ...(body?.policy?.maxEpisodicEntries !== undefined ? { maxEpisodicEntries: body.policy.maxEpisodicEntries } : {}),
          ...(body?.policy?.staleSemanticDays !== undefined ? { staleSemanticDays: body.policy.staleSemanticDays } : {}),
          ...(body?.policy?.deduplicate !== undefined ? { deduplicate: body.policy.deduplicate } : {}),
          ...(body?.policy?.cleanOrphanLinks !== undefined ? { cleanOrphanLinks: body.policy.cleanOrphanLinks } : {}),
          dryRun: body?.dryRun ?? body?.policy?.dryRun ?? false,
        };
        const r = await inspector.tidy(params.agentId, policy);
        if (r.ok && !r.value.dryRun) {
          recordTidyScheduleRun(db, params.agentId, r.value);
          emitResourceChanged("memory", "tidy", params.agentId);
        }
        return sendResult(r, set);
      },
      { body: TidyRequestBody },
    )
    .get("/:agentId/tidy-schedule", ({ params }) => ({
      schedule: getTidySchedule(db, params.agentId),
    }))
    .put(
      "/:agentId/tidy-schedule",
      ({ params, body }) => {
        const schedule = upsertTidySchedule(db, params.agentId, body);
        emitResourceChanged("memory", "tidy-schedule", params.agentId);
        return { schedule };
      },
      { body: TidyScheduleBody },
    )
    .get(
      "/:agentId/graph",
      async ({ params, query, set }) => {
        const depth = query.depth ? Math.max(1, Math.min(4, Number(query.depth) || 2)) : 2;
        const r = await inspector.getGraph(params.agentId, {
          ...(query.startId ? { startId: query.startId } : {}),
          depth,
        });
        return sendResult(r, set);
      },
      { query: t.Object({ startId: t.Optional(t.String()), depth: t.Optional(t.String()) }) },
    )
    .post(
      "/:agentId/links",
      async ({ params, body, set }) => {
        if (body.source === body.target) {
          set.status = 400;
          return { error: "source and target must be distinct memory entry ids" };
        }
        const r = await inspector.addLink(params.agentId, {
          source: body.source,
          target: body.target,
          type: normalizeLinkType(body.type),
          ...(body.strength !== undefined ? { strength: body.strength } : {}),
        });
        if (r.ok) emitResourceChanged("memory", "link", params.agentId);
        return sendResult(r, set);
      },
      { body: AddLinkBody },
    )
    .delete(
      "/:agentId/links",
      async ({ params, body, query, set }) => {
        const source = body?.source ?? query.source ?? "";
        const target = body?.target ?? query.target ?? "";
        if (!source || !target) {
          set.status = 400;
          return { error: "source and target are required" };
        }
        const r = await inspector.deleteLink(params.agentId, { source, target });
        if (r.ok) emitResourceChanged("memory", "unlink", params.agentId);
        return sendResult(r, set);
      },
      {
        body: DeleteLinkBody,
        query: t.Object({ source: t.Optional(t.String()), target: t.Optional(t.String()) }),
      },
    )
    .delete("/:agentId", async ({ params, set }) => {
      const r = await inspector.clearAll(params.agentId);
      if (!r.ok) return sendResult(r, set);
      emitResourceChanged("memory", "clear", params.agentId);
      return { cleared: true, ...r.value };
    })
    .patch(
      "/:agentId/semantic/:id",
      async ({ params, body, set }) => {
        const r = await inspector.updateSemantic(params.agentId, params.id, body);
        if (r.ok) emitResourceChanged("memory", "update", params.id);
        return sendResult(r, set);
      },
      { body: SemanticPatchBody },
    )
    .delete("/:agentId/semantic/:id", async ({ params, set }) => {
      const r = await inspector.deleteSemantic(params.agentId, params.id);
      if (r.ok) emitResourceChanged("memory", "delete", params.id);
      return r.ok ? { deleted: true } : sendResult(r, set);
    })
    .patch(
      "/:agentId/procedural/:id",
      async ({ params, body, set }) => {
        const r = await inspector.updateProcedural(params.agentId, params.id, body);
        if (r.ok) emitResourceChanged("memory", "update-procedural", params.id);
        return sendResult(r, set);
      },
      { body: ProceduralPatchBody },
    )
    .delete("/:agentId/procedural/:id", async ({ params, set }) => {
      const r = await inspector.deleteProcedural(params.agentId, params.id);
      if (r.ok) emitResourceChanged("memory", "delete-procedural", params.id);
      return r.ok ? { deleted: true } : sendResult(r, set);
    });
