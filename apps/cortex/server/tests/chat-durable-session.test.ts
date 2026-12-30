/**
 * Wave 2 (Item 349 + GH #611): Cortex durable ChatSession binding tests.
 *
 * Covers:
 * - Zero second DB (C1): `session_entries` + `session_snapshots` live inside Cortex's existing SQLite DB.
 * - Multi-turn structured follow-ups ("delete it", "continue") with zero `--- Conversation history ---` flattening.
 * - GH #611 fabricated-ID rejection across turns (zero-tool assistant prose carries `groundedIds: []` and never self-grounds).
 * - `fork(fromEntryId)` via service and `POST /api/chat/sessions/:sessionId/fork` leaving parent DAG unmutated.
 * - Blob-free `compact_boundary` (`hasEmbeddedHistoryBlob === false`) + sticky `SessionSnapshot` survival across compaction and rebuild.
 * - `GET /api/chat/sessions/:sessionId` returning `sessionSnapshot` + `cacheTelemetry` and `GET /sessions/:sessionId/entries`.
 * - Zero `--- Conversation history ---` flattening in `utilityPrompt`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasEmbeddedHistoryBlob, type CompactBoundarySessionEntry, type TurnSessionEntry } from "@reactive-agents/core";
import { HISTORY_BLOCK_MARKER } from "@reactive-agents/reasoning";
import { openDatabase } from "../db/schema.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { chatRouter } from "../api/chat.js";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { utilityPrompt } from "../services/utility-agent.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";

const FIXTURE = join(import.meta.dir, "fixtures", "malformed-schema-mcp-server.ts");
const MCP_ID = "durable-session-mcp-fixture";
const ECHO_TOOL = "matrix/echo";

const DB_DIR = tmpDir("cortex-durable-session-db");
const DB_PATH = join(DB_DIR, "cortex.db");
const TRACE_DIR = tmpDir("cortex-durable-session-traces");
const prevTraceDir = process.env.CORTEX_TRACE_DIR;

let db: ReturnType<typeof openDatabase>;
let svc: ChatSessionService;
let app: ReturnType<typeof chatRouter>;

beforeAll(() => {
  process.env.CORTEX_TRACE_DIR = TRACE_DIR;
  db = openDatabase(DB_PATH);
  insertMcpServer(db, MCP_ID, {
    name: "matrix",
    transport: "stdio",
    command: "bun",
    args: [FIXTURE],
  });
  svc = new ChatSessionService(db, {
    summarize: async (turns) =>
      `## Goal\nKeep ${turns.length} turns compact.\n\n## Decisions\n- Preserved durable session state.`,
    title: async () => "Durable Session",
  });
  app = chatRouter(svc);
});

afterAll(async () => {
  await svc.disposeAll();
  db.close();
  if (prevTraceDir === undefined) delete process.env.CORTEX_TRACE_DIR;
  else process.env.CORTEX_TRACE_DIR = prevTraceDir;
  rmDbFiles(DB_PATH);
  rmTmpDirs();
});

async function streamTurn(sessionId: string, message: string): Promise<{
  readonly events: ChatStreamEvent[];
  readonly completed: Extract<ChatStreamEvent, { _tag: "StreamCompleted" }>;
}> {
  const events: ChatStreamEvent[] = [];
  for await (const e of svc.chatStream(sessionId, message)) events.push(e);
  const completed = events.find((e) => e._tag === "StreamCompleted");
  if (completed?._tag !== "StreamCompleted") {
    throw new Error(`Expected StreamCompleted, got: ${events.map((e) => e._tag).join(", ")}`);
  }
  return { events, completed };
}

describe("Cortex durable ChatSession binding (Wave 2: Item 349 + #611)", () => {
  it("initializes session_entries and session_snapshots inside existing Cortex SQLite DB with zero second DB", () => {
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain("session_entries");
    expect(tables).toContain("session_snapshots");

    const dbFiles = readdirSync(dirname(DB_PATH)).filter((f) => f.endsWith(".db"));
    expect(dbFiles).toEqual(["cortex.db"]);
  });

  it("utilityPrompt uses '--- Quoted context ---' with zero '--- Conversation history ---' flattening", () => {
    const prompt = utilityPrompt("User: hello\nAssistant: hi", "Summarize.");
    expect(prompt).toContain("--- Quoted context ---");
    expect(prompt).toContain("--- Current message ---");
    expect(prompt).not.toContain(HISTORY_BLOCK_MARKER);
  });

  it("executes multi-turn follow-up ('delete it') via structured sessionMessages with zero flattened history", async () => {
    const sessionId = await svc.createSession({
      name: "structured follow-up",
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: true,
        askBeforeRiskyTools: false,
        strategy: "reactive",
        mcpServerIds: [MCP_ID],
        maxIterations: 4,
        testScenario: [
          { match: "find the draft", toolCall: { name: ECHO_TOOL, args: { text: "draft_9f8e7d6c5b4a" } } },
          { match: "echo:draft_9f8e7d6c5b4a", text: "Found draft `draft_9f8e7d6c5b4a`." },
          { match: "delete it", toolCall: { name: ECHO_TOOL, args: { text: "deleted:draft_9f8e7d6c5b4a" } } },
          { match: "echo:deleted:draft_9f8e7d6c5b4a", text: "Deleted `draft_9f8e7d6c5b4a`." },
        ],
      },
    });

    const t1 = await streamTurn(sessionId, "Find the draft invoice.");
    expect(t1.completed.success).toBe(true);
    expect(t1.completed.output).toContain("draft_9f8e7d6c5b4a");

    // Verify structured DAG projection before turn 2 carries zero flattened history markers.
    const proj = svc.durable.projectForTurn(sessionId, { input: "delete it" });
    expect(proj.projection.stableMessageCount).toBeGreaterThanOrEqual(4);
    for (const msg of proj.projection.kernelMessages) {
      const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      expect(txt).not.toContain(HISTORY_BLOCK_MARKER);
    }
    expect(proj.projection.kernelMessages.some((m) => m.role === "tool_result")).toBe(true);

    const t2 = await streamTurn(sessionId, "delete it");
    expect(t2.completed.success).toBe(true);
    expect(t2.completed.output).toContain("Deleted");

    const entries = svc.getSessionEntries(sessionId);
    const kinds = entries.map((e) => e.kind);
    expect(kinds.filter((k) => k === "turn")).toHaveLength(4);
    expect(kinds.filter((k) => k === "tool_call")).toHaveLength(2);
    expect(kinds.filter((k) => k === "tool_result")).toHaveLength(2);

    // HTTP GET /api/chat/sessions/:sessionId exposes sessionSnapshot + cacheTelemetry
    const res = await app.handle(new Request(`http://localhost/api/chat/sessions/${sessionId}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionSnapshot?: { sessionId: string };
      cacheTelemetry?: { totalTurns: number };
    };
    expect(body.sessionSnapshot?.sessionId).toBe(sessionId);
    expect(body.cacheTelemetry?.totalTurns).toBe(2);

    // HTTP GET /api/chat/sessions/:sessionId/entries exposes structured DAG entries
    const entriesRes = await app.handle(new Request(`http://localhost/api/chat/sessions/${sessionId}/entries`));
    expect(entriesRes.status).toBe(200);
    const entriesBody = (await entriesRes.json()) as { entries: unknown[] };
    expect(entriesBody.entries).toHaveLength(entries.length);
  }, 60_000);

  it("resolves 'continue' against a suspendedGoal in volatile tail without mutating static systemPrompt and clears it on success", async () => {
    const sessionId = await svc.createSession({
      name: "continue suspended goal",
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: true,
        askBeforeRiskyTools: false,
        strategy: "reactive",
        systemPrompt: "Static Cortex assistant prompt.",
        maxIterations: 3,
        testScenario: [
          { match: "Resume suspended goal", text: "Resumed and completed the billing migration." },
          { text: "Fallback reply." },
        ],
      },
    });

    svc.updateSessionSnapshot(sessionId, {
      suspendedGoal: {
        goal: "Migrate billing invoices to v2",
        reason: "paused",
        runId: "run_paused_1",
        pendingSummary: "2 batches remaining",
        suspendedAt: Date.now(),
      },
    });

    const pre = svc.durable.projectForTurn(sessionId, {
      input: "continue",
      staticSystemPrompt: "Static Cortex assistant prompt.",
    });
    expect(pre.resumedSuspendedGoal).toBe(true);
    expect(pre.projection.systemPrompt).toBe("Static Cortex assistant prompt.");
    expect(pre.projection.volatileTailText).toContain("Resume suspended goal: Migrate billing invoices to v2");

    const turn = await streamTurn(sessionId, "continue");
    expect(turn.completed.success).toBe(true);
    expect(turn.completed.output).toContain("Resumed and completed");

    // Suspended goal clears once the continuation turn completes cleanly.
    const snapAfter = svc.getSessionSnapshot(sessionId);
    expect(snapAfter.suspendedGoal).toBeUndefined();
  }, 60_000);

  it("GH #611: rejects a fabricated ID from an earlier zero-tool assistant turn across turns while allowing tool-grounded IDs", async () => {
    const fabricatedId = "evt_7a8b9c0d1e2f";
    const fabricatedClaim = `The stamp returned by \`${ECHO_TOOL}\` is \`${fabricatedId}\`.`;

    const sessionId = await svc.createSession({
      name: "gh-611-fabricated",
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: false,
        askBeforeRiskyTools: false,
        strategy: "reactive",
        mcpServerIds: [MCP_ID],
        maxIterations: 4,
        testScenario: [
          { match: "remember this id", text: `Sure, your event id is ${fabricatedId}.` },
          { match: "confirm the stamp", text: fabricatedClaim },
        ],
      },
    });

    // Turn 1: zero-tool direct turn where assistant mentions an ungrounded ID in prose.
    const t1 = await streamTurn(sessionId, "Please remember this id for me.");
    expect(t1.completed.success).not.toBe(false);
    expect(t1.completed.output).toContain(fabricatedId);

    const turn1Assistant = svc
      .getSessionEntries(sessionId)
      .find((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "assistant");
    expect(turn1Assistant).toBeDefined();
    // Explicit empty array [] (never undefined) so Turn 1 prose never self-grounds.
    expect(turn1Assistant?.groundedIds).toEqual([]);

    // Enable tools for Turn 2 and ask model to confirm the stamp without calling the tool.
    await svc.updateSessionConfig(sessionId, { enableTools: true });
    const t2 = await streamTurn(sessionId, "Confirm the stamp from matrix/echo.");
    expect(t2.completed.success).toBe(false);
    expect(t2.completed.error).toContain(fabricatedClaim);
  }, 60_000);

  it("fork(fromEntryId) clones the DAG prefix + sticky snapshot and leaves the parent DAG unmutated", async () => {
    const sessionId = await svc.createSession({
      name: "parent-thread",
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: false,
      },
      seedTurns: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Second question" },
        { role: "assistant", content: "Second answer" },
      ],
    });

    svc.updateSessionSnapshot(sessionId, {
      activatedSkills: [{ name: "sql-audit", activatedAt: 1000 }],
    });

    const parentEntriesBefore = svc.getSessionEntries(sessionId);
    const parentTurns = parentEntriesBefore.filter((e): e is TurnSessionEntry => e.kind === "turn");
    expect(parentTurns).toHaveLength(4);
    const firstAssistantEntryId = parentTurns[1]!.entryId;

    // Fork at Turn 1's assistant entry via HTTP POST /api/chat/sessions/:sessionId/fork
    const forkRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/fork`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromEntryId: firstAssistantEntryId, name: "branch-1" }),
      }),
    );
    expect(forkRes.status).toBe(200);
    const { sessionId: forkId } = (await forkRes.json()) as { sessionId: string };
    expect(forkId).not.toBe(sessionId);

    // Parent DAG is completely unmutated.
    const parentEntriesAfter = svc.getSessionEntries(sessionId);
    expect(parentEntriesAfter.map((e) => e.entryId)).toEqual(parentEntriesBefore.map((e) => e.entryId));
    expect(svc.getSession(sessionId)?.turns).toHaveLength(4);

    // Fork contains only the first exchange with remapped entry IDs and cloned sticky snapshot.
    const forkEntries = svc.getSessionEntries(forkId);
    expect(forkEntries).toHaveLength(2);
    expect(forkEntries[0]!.entryId).not.toBe(parentTurns[0]!.entryId);
    expect(forkEntries[1]!.parentEntryId).toBe(forkEntries[0]!.entryId);
    expect(svc.getSession(forkId)?.turns).toHaveLength(2);
    expect(svc.getSessionSnapshot(forkId).activatedSkills.map((s) => s.name)).toEqual(["sql-audit"]);

    // Invalid fromEntryId returns 404 without leaving an orphan session.
    const badRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/fork`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromEntryId: "se_nonexistent" }),
      }),
    );
    expect(badRes.status).toBe(404);
  });

  it("compact appends a blob-free compact_boundary and preserves sticky SessionSnapshot across compaction and rebuild", async () => {
    const sessionId = await svc.createSession({
      name: "compact-sticky",
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: false,
      },
      seedTurns: [
        { role: "user", content: "Inspect invoice inv_aabbccddeeff" },
        { role: "assistant", content: "Inspected invoice inv_aabbccddeeff." },
        { role: "user", content: "Summarize findings" },
        { role: "assistant", content: "All checks passed." },
      ],
    });

    svc.updateSessionSnapshot(sessionId, {
      activatedSkills: [{ name: "finance-review", activatedAt: 100 }],
      hydratedMcpServers: [{ serverId: MCP_ID, serverName: "matrix", hydratedAt: 101, toolCount: 1 }],
      activeGrants: [{ grantId: "grant_1", scope: "session", target: "matrix/echo", remainingCalls: 3 }],
      activeChildren: [{ runId: "child_run_1", role: "auditor", status: "running", startedAt: 102 }],
    });

    const compactResult = await svc.compact(sessionId, { keepLast: 0 });
    expect(compactResult.compacted).toBe(4);

    const entries = svc.getSessionEntries(sessionId);
    const boundary = entries.find(
      (e): e is CompactBoundarySessionEntry => e.kind === "compact_boundary",
    );
    expect(boundary).toBeDefined();
    expect(hasEmbeddedHistoryBlob(boundary)).toBe(false);
    expect(boundary!.compactedCount).toBeGreaterThanOrEqual(4);
    expect(boundary!.summary).toContain("Preserved durable session state.");

    // Projection slices strictly from compact_boundary forward (prior turns are not re-sent verbatim).
    const projected = svc.durable.projectForTurn(sessionId, { input: "What next?" });
    expect(projected.projection.activeBoundaryEntryId).toBe(boundary!.entryId);
    expect(projected.projection.stableMessageCount).toBe(1);

    // Sticky SessionSnapshot survives compaction AND full session eviction / rebuild!
    await svc.disposeAll();
    const snap = svc.getSessionSnapshot(sessionId);
    expect(snap.activatedSkills.map((s) => s.name)).toEqual(["finance-review"]);
    expect(snap.hydratedMcpServers.map((m) => m.serverId)).toEqual([MCP_ID]);
    expect(snap.activeGrants.map((g) => g.grantId)).toEqual(["grant_1"]);
    expect(snap.activeChildren.map((c) => c.runId)).toEqual(["child_run_1"]);
  });

  it("append-only log: resync, clear and delete are logical resets that never delete rows and reseed from turns", async () => {
    const sessionId = await svc.createSession({
      name: "append-only-reset",
      agentConfig: { provider: "test", model: "test-model", enableTools: false },
      seedTurns: [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
      ],
    });
    const rawCount = (): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE session_id = ?").get(sessionId) as { n: number }).n;
    const turnEntries = (): readonly TurnSessionEntry[] =>
      svc.durable.getEntries(sessionId).filter((e): e is TurnSessionEntry => e.kind === "turn");

    expect(turnEntries().map((e) => e.content)).toEqual(["first question", "first answer"]);
    const afterSeed = rawCount();

    // resync (rewind/editSummary path): reset appended, then reseeded; old rows remain.
    svc.durable.resyncFromTurns(sessionId);
    expect(turnEntries().map((e) => e.content)).toEqual(["first question", "first answer"]);
    expect(rawCount()).toBeGreaterThan(afterSeed);

    // clear: logical reset; the active chain reseeds from cortex_chat_turns without row deletion.
    const beforeClear = rawCount();
    svc.durable.clear(sessionId);
    expect(rawCount()).toBeGreaterThanOrEqual(beforeClear);
    expect(turnEntries().map((e) => e.content)).toEqual(["first question", "first answer"]);

    // delete: same logical reset semantics.
    const beforeDelete = rawCount();
    svc.durable.delete(sessionId);
    expect(rawCount()).toBeGreaterThanOrEqual(beforeDelete);
  });
});
