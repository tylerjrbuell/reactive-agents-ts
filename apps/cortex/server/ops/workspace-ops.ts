/**
 * `memory.*`, `mcp.*`, and `skills.*` Cortex operations.
 * Delegates directly to `MemoryInspector`, `memory-tidy-service`, `db/mcp-queries`,
 * `McpServerTester`, and `skill-filesystem`.
 */
import type { MemoryTidyPolicy } from "@reactive-agents/memory";
import { Effect, Schema } from "effect";
import {
  deleteMcpServer,
  getMcpServer,
  listCachedToolsForServers,
  listMcpServers,
  parseMcpConfig,
  setMcpServerEnabled,
} from "../db/mcp-queries.js";
import { isSkillEvolutionMode } from "../services/agent-skills.js";
import { getTidySchedule, recordTidyScheduleRun } from "../services/memory-tidy-service.js";
import { listFilesystemSkillSummaries } from "../services/skill-filesystem.js";
import {
  CortexOpError,
  EmptyInputSchema,
  UnknownRecordSchema,
  clampPositiveInt,
  defineCortexOp,
  notifyMutated,
  opErrorMessage,
  optBool,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const PinMemoryInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent ID." }),
  entryId: Schema.String.annotations({ description: "Semantic memory entry ID to pin or unpin." }),
  pinned: Schema.Boolean.annotations({ description: "True to pin into core memory, false to unpin." }),
});

const TidyMemoryInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent ID." }),
  dryRun: optBool("When true, preview counts with zero mutations (default false)."),
  maxSemanticEntries: optNum("Optional cap on total semantic entries."),
  episodicRetentionDays: optNum("Optional episodic retention window in days."),
  scrubPoison: optBool("Whether to scrub poisoned unpinned semantic entries (default true)."),
  deduplicate: optBool("Whether to collapse duplicate semantic entries (default true)."),
});

const MemoryGraphInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent ID." }),
  startId: optStr("Optional semantic entry ID to traverse from."),
  depth: optNum("Traversal depth from startId between 1 and 4 (default 2)."),
});

const ToggleMcpInput = Schema.Struct({
  name: Schema.String.annotations({ description: "Saved MCP server name." }),
  enabled: Schema.Boolean.annotations({ description: "Desired enabled state." }),
});

const McpNameInput = Schema.Struct({
  name: Schema.String.annotations({ description: "Saved MCP server name." }),
});

const McpTestInput = Schema.Struct({
  serverId: optStr("Saved MCP server ID from mcp.list. Provide serverId or name."),
  name: optStr("Saved MCP server name. Provide serverId or name."),
});

const ListSkillsInput = Schema.Struct({
  query: optStr("Optional substring filter on skill name or description."),
  limit: optNum("Maximum skills to return per source (default 25, max 100)."),
});

const DeleteSkillInput = Schema.Struct({
  id: Schema.String.annotations({ description: "SQLite library skill ID to delete." }),
});

const SetSkillModeInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target agent ID." }),
  skillName: Schema.String.annotations({ description: "Living skill name." }),
  mode: Schema.Literal("auto", "suggest", "locked").annotations({
    description: "Skill evolution mode: auto, suggest, or locked.",
  }),
});

function findMcpRowByName(db: Parameters<typeof listMcpServers>[0], name: string) {
  const target = name.trim().toLowerCase();
  return listMcpServers(db).find((row) => row.name.trim().toLowerCase() === target);
}

/** All `memory.*`, `mcp.*`, and `skills.*` operations. */
export const WORKSPACE_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "memory.pin",
    summary: "Pin or unpin a semantic memory entry in a bot Pinned Core so tidy never prunes it.",
    effect: "write",
    input: PinMemoryInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        if (!deps.memoryInspector) {
          return yield* Effect.fail(
            new CortexOpError({ message: "Memory inspector is not wired in this runtime.", code: "service-unavailable" }),
          );
        }
        const inspector = deps.memoryInspector;
        const agentId = yield* requireTrimmed(input.agentId, "agentId");
        const entryId = yield* requireTrimmed(input.entryId, "entryId");
        const res = yield* Effect.tryPromise({
          try: () => inspector.setPinned(agentId, entryId, input.pinned),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: "tool-error" }));
        }
        notifyMutated(deps, "memory", input.pinned ? "pin" : "unpin", entryId);
        return {
          agentId,
          id: res.value.id,
          pinned: res.value.pinned,
          summary: res.value.summary || res.value.content,
        };
      }),
  }),

  defineCortexOp({
    id: "memory.tidy",
    summary: "Run deterministic zero-token Tier-0 memory maintenance in dry-run preview or live mode.",
    effect: "write",
    input: TidyMemoryInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        if (!deps.memoryInspector) {
          return yield* Effect.fail(
            new CortexOpError({ message: "Memory inspector is not wired in this runtime.", code: "service-unavailable" }),
          );
        }
        const inspector = deps.memoryInspector;
        const agentId = yield* requireTrimmed(input.agentId, "agentId");
        const saved = getTidySchedule(deps.db, agentId);
        const policy: MemoryTidyPolicy = {
          maxSemanticEntries: input.maxSemanticEntries ?? saved?.maxSemanticEntries,
          episodicRetentionDays: input.episodicRetentionDays ?? saved?.episodicRetentionDays,
          scrubPoison: input.scrubPoison ?? saved?.scrubPoison,
          ...(input.deduplicate !== undefined ? { deduplicate: input.deduplicate } : {}),
          dryRun: input.dryRun ?? false,
        };
        const res = yield* Effect.tryPromise({
          try: () => inspector.tidy(agentId, policy),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: "tool-error" }));
        }
        if (!res.value.dryRun) {
          recordTidyScheduleRun(deps.db, agentId, res.value);
          notifyMutated(deps, "memory", "tidy", agentId);
        }
        return res.value;
      }),
  }),

  defineCortexOp({
    id: "memory.graph",
    summary: "Inspect an agent Zettelkasten semantic memory graph of nodes and typed links.",
    effect: "read",
    input: MemoryGraphInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        if (!deps.memoryInspector) {
          return yield* Effect.fail(
            new CortexOpError({ message: "Memory inspector is not wired in this runtime.", code: "service-unavailable" }),
          );
        }
        const inspector = deps.memoryInspector;
        const agentId = yield* requireTrimmed(input.agentId, "agentId");
        const res = yield* Effect.tryPromise({
          try: () =>
            inspector.getGraph(agentId, {
              ...(input.startId?.trim() ? { startId: input.startId.trim() } : {}),
              ...(input.depth !== undefined ? { depth: input.depth } : {}),
            }),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: "tool-error" }));
        }
        return res.value;
      }),
  }),

  defineCortexOp({
    id: "mcp.list",
    summary: "List configured MCP servers with transport, enabled state, and cached tool counts.",
    effect: "read",
    input: EmptyInputSchema,
    output: UnknownRecordSchema,
    run: (deps) =>
      Effect.sync(() => {
        const rows = listMcpServers(deps.db);
        const cached = listCachedToolsForServers(
          deps.db,
          rows.map((r) => r.server_id),
        );
        const toolCountById = new Map<string, number>();
        for (const t of cached) {
          toolCountById.set(t.server_id, (toolCountById.get(t.server_id) ?? 0) + 1);
        }
        const connected = deps.getConnectedMcpServerNames?.() ?? new Set<string>();
        return {
          servers: rows.map((r) => ({
            serverId: r.server_id,
            name: r.name,
            transport: parseMcpConfig(r).transport,
            enabled: r.enabled === 1,
            connected: connected.has(r.name),
            cachedTools: toolCountById.get(r.server_id) ?? 0,
          })),
        };
      }),
  }),

  defineCortexOp({
    id: "mcp.toggle",
    summary: "Enable or disable a saved MCP server configuration by name.",
    effect: "write",
    offerable: true,
    input: ToggleMcpInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const name = yield* requireTrimmed(input.name, "name");
        const row = findMcpRowByName(deps.db, name);
        if (!row) {
          return yield* Effect.fail(
            new CortexOpError({ message: `MCP server "${name}" not found.`, code: "not-found" }),
          );
        }
        setMcpServerEnabled(deps.db, row.server_id, input.enabled);
        notifyMutated(deps, "mcp", "toggle", row.server_id);
        return { ok: true, name: row.name, enabled: input.enabled };
      }),
  }),

  defineCortexOp({
    id: "mcp.test",
    summary: "Test connectivity and list discovered tools for a saved MCP server by serverId or name.",
    effect: "read",
    input: McpTestInput,
    output: Schema.Unknown,
    validate: (input) =>
      input.serverId?.trim() || input.name?.trim()
        ? undefined
        : 'Missing "serverId" or "name" (expected non-empty string).',
    run: (deps, input) =>
      Effect.gen(function* () {
        if (!deps.testMcpServer) {
          return yield* Effect.fail(
            new CortexOpError({ message: "MCP server tester is not wired in this runtime.", code: "service-unavailable" }),
          );
        }
        const tester = deps.testMcpServer;
        const serverId = input.serverId?.trim() ?? "";
        const name = input.name?.trim() ?? "";
        if (!serverId && !name) {
          return yield* Effect.fail(
            new CortexOpError({
              message: 'Missing "serverId" or "name" (expected non-empty string).',
              code: "invalid-params",
              protocolInvalidParams: true,
            }),
          );
        }
        const identifier = serverId || name;
        const row = serverId
          ? getMcpServer(deps.db, serverId)
          : findMcpRowByName(deps.db, name);
        if (!row) {
          return yield* Effect.fail(
            new CortexOpError({ message: `MCP server "${identifier}" not found.`, code: "not-found" }),
          );
        }
        const res = yield* Effect.tryPromise({
          try: () => tester(row.server_id),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res) {
          return yield* Effect.fail(
            new CortexOpError({ message: `MCP server "${identifier}" not found.`, code: "not-found" }),
          );
        }
        return { serverId: row.server_id, name: row.name, ...res };
      }),
  }),

  defineCortexOp({
    id: "mcp.delete",
    summary: "Permanently delete a saved MCP server configuration by name.",
    effect: "destructive",
    input: McpNameInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const name = yield* requireTrimmed(input.name, "name");
        const row = findMcpRowByName(deps.db, name);
        if (!row) {
          return yield* Effect.fail(
            new CortexOpError({ message: `MCP server "${name}" not found.`, code: "not-found" }),
          );
        }
        deleteMcpServer(deps.db, row.server_id);
        notifyMutated(deps, "mcp", "delete", row.server_id);
        return { deleted: true, name: row.name };
      }),
  }),

  defineCortexOp({
    id: "skills.list",
    summary: "List SQLite library skills and filesystem skill summaries.",
    effect: "read",
    input: ListSkillsInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const limit = (yield* clampPositiveInt(input.limit, "limit", 100)) ?? 25;
        const q = input.query?.trim().toLowerCase() ?? "";
        const libraryRows = deps.db
          .prepare("SELECT id, name, description, created_at FROM skills ORDER BY created_at DESC LIMIT ?")
          .all(limit * 4) as Array<{ id: number; name: string; description: string | null; created_at: number }>;
        const librarySkills = libraryRows
          .filter((r) => !q || `${r.name} ${r.description ?? ""}`.toLowerCase().includes(q))
          .slice(0, limit)
          .map((r) => ({
            id: String(r.id),
            name: r.name,
            description: r.description ?? "",
            source: "library" as const,
          }));
        const filesystemSkills = listFilesystemSkillSummaries()
          .filter((s) => !q || `${s.name} ${s.description}`.toLowerCase().includes(q))
          .slice(0, limit)
          .map((s) => ({
            name: s.name,
            description: s.description,
            source: "filesystem" as const,
          }));
        return { librarySkills, filesystemSkills };
      }),
  }),

  defineCortexOp({
    id: "skills.delete",
    summary: "Permanently delete a SQLite library skill by ID.",
    effect: "destructive",
    input: DeleteSkillInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const id = yield* requireTrimmed(input.id, "id");
        const existing = deps.db.prepare("SELECT id FROM skills WHERE id = ?").get(id);
        if (!existing) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Skill "${id}" not found.`, code: "not-found" }),
          );
        }
        deps.db.prepare("DELETE FROM skills WHERE id = ?").run(id);
        notifyMutated(deps, "skills", "delete", id);
        return { deleted: true, id };
      }),
  }),

  defineCortexOp({
    id: "skills.setMode",
    summary: "Set a living agent skill evolution mode to auto, suggest, or locked.",
    effect: "write",
    offerable: true,
    input: SetSkillModeInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        if (!isSkillEvolutionMode(input.mode)) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Invalid mode "${input.mode}".`, code: "invalid-params" }),
          );
        }
        if (!deps.setAgentSkillMode) {
          return yield* Effect.fail(
            new CortexOpError({
              message: "Living agent skill management is not wired in this runtime.",
              code: "service-unavailable",
            }),
          );
        }
        const setter = deps.setAgentSkillMode;
        const agentId = yield* requireTrimmed(input.agentId, "agentId");
        const skillName = yield* requireTrimmed(input.skillName, "skillName");
        const res = yield* Effect.tryPromise({
          try: () => setter(agentId, skillName, input.mode),
          catch: (err) => new CortexOpError({ message: opErrorMessage(err), code: "tool-error" }),
        });
        if (!res.ok) {
          return yield* Effect.fail(new CortexOpError({ message: res.error, code: "tool-error" }));
        }
        notifyMutated(deps, "skills", "mode", res.agentId);
        return {
          ok: true,
          agentId: res.agentId,
          skillName: res.name,
          mode: res.mode,
        };
      }),
  }),
];
