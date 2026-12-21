// Run: bun run repo test apps/cortex/server/tests/mcp-tool-delta-poller.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { createTrigger } from "../services/triggers.js";
import { McpToolDeltaPoller } from "../services/stimulus/mcp-tool-delta-poller.js";
import { readTriggerCursor } from "../services/stimulus/http-delta-poller.js";
import type { Stimulus } from "../services/stimulus/types.js";
import { triggersRouter } from "../api/triggers.js";

describe("McpToolDeltaPoller (5th generic stimulus ingress transport)", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    createGatewayAgent(
      db,
      "ops-bot",
      "Ops Bot",
      JSON.stringify({ prompt: "Watch connector deltas" }),
      null,
    );
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "streamable-http",
      endpoint: "https://mcp.notion.com/mcp",
    });
  });

  afterEach(() => {
    db.close();
  });

  it("polls with 0 LLM tokens, skips when unchanged (evaluatePrecheck), and emits structured delta on change", async () => {
    const created = await Effect.runPromise(
      createTrigger(db, {
        id: "trig-notion-roadmap",
        autonomicId: "ops-bot",
        name: "Watch Notion Roadmap",
        kind: "mcp_poll",
        config: {
          mcpPoll: {
            serverId: "srv-notion",
            serverName: "notion",
            toolName: "notion/query_database",
            toolArgs: { database_id: "db-roadmap" },
            resourceId: "db-roadmap",
            resourceLabel: "Product Roadmap",
            itemsPath: "results",
            itemIdPath: "id",
            updatedAtPath: "last_edited_time",
            intervalSec: 60,
            eventName: "notion.database.updated",
          },
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    let pages = [
      { id: "p-1", title: "Launch v1", last_edited_time: "2026-12-21T10:00:00Z" },
    ];
    const emitted: Stimulus[] = [];
    const poller = new McpToolDeltaPoller(db, {
      invokeTool: async () => ({ results: pages }),
      onStimulus: (s) => emitted.push(s),
    });

    // Poll 1: initial item emits 1 structured delta with 0 LLM tokens
    const r1 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r1.ok).toBe(true);
    expect(r1.notModified).toBe(false);
    expect(r1.tokensUsed).toBe(0);
    expect(r1.stimuli).toHaveLength(1);
    expect(r1.stimuli[0]?.transport).toBe("mcp_poll");
    expect(r1.stimuli[0]?.eventName).toBe("notion.database.updated");
    expect(r1.stimuli[0]?.payload._connectorResourceId).toBe("db-roadmap");
    expect(emitted).toHaveLength(1);

    // Poll 2: identical snapshot -> evaluatePrecheck skips with 0 tokens, 0 new stimuli
    const r2 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r2.ok).toBe(true);
    expect(r2.notModified).toBe(true);
    expect(r2.tokensUsed).toBe(0);
    expect(r2.stimuli).toHaveLength(0);
    expect(emitted).toHaveLength(1);

    // Poll 3: existing page updated + new page added -> emits both changed items
    pages = [
      { id: "p-1", title: "Launch v1 (edited)", last_edited_time: "2026-12-21T10:05:00Z" },
      { id: "p-2", title: "Launch v2", last_edited_time: "2026-12-21T10:06:00Z" },
    ];
    const r3 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r3.ok).toBe(true);
    expect(r3.notModified).toBe(false);
    expect(r3.tokensUsed).toBe(0);
    expect(r3.stimuli).toHaveLength(2);
    expect(emitted).toHaveLength(3);
  });

  it("coalesces bursts via @reactive-agents/gateway makeCoalesceBuffer", async () => {
    const created = await Effect.runPromise(
      createTrigger(db, {
        id: "trig-coalesce",
        autonomicId: "ops-bot",
        name: "Coalesced Slack Watch",
        kind: "mcp_poll",
        config: {
          mcpPoll: {
            serverId: "srv-notion",
            toolName: "notion/query_database",
            itemsPath: "results",
            itemIdPath: "id",
            updatedAtPath: "ts",
            coalesceWindowMs: 5_000,
          },
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    let clock = 1_000;
    let items = [
      { id: "m-1", ts: "1" },
      { id: "m-2", ts: "2" },
    ];
    const emitted: Stimulus[] = [];
    const poller = new McpToolDeltaPoller(db, {
      nowMs: () => clock,
      invokeTool: async () => ({ results: items }),
      onStimulus: (s) => emitted.push(s),
    });

    // Burst poll 1 at t=1000 -> buffered (window is 5000ms)
    const r1 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r1.ok).toBe(true);
    expect(r1.stimuli).toHaveLength(0);
    expect(r1.coalescedPending).toBe(2);
    expect(emitted).toHaveLength(0);

    // Burst poll 2 at t=2500 -> adds 3rd item to same bucket
    clock = 2_500;
    items = [...items, { id: "m-3", ts: "3" }];
    const r2 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r2.coalescedPending).toBe(3);
    expect(emitted).toHaveLength(0);

    // Advance past coalesce window (t=6500) -> flushes as 1 coalesced batch stimulus!
    clock = 6_500;
    const r3 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(r3.ok).toBe(true);
    expect(r3.stimuli).toHaveLength(1);
    expect(r3.stimuli[0]?.payload.coalesced).toBe(true);
    expect(r3.stimuli[0]?.payload.batchSize).toBe(3);
    expect(emitted).toHaveLength(1);
  });

  it("trips per-trigger circuit breaker on repeated failures and supports 0-token test-fire", async () => {
    const created = await Effect.runPromise(
      createTrigger(db, {
        id: "trig-breaker",
        autonomicId: "ops-bot",
        name: "Breaker Test",
        kind: "mcp_poll",
        config: {
          mcpPoll: {
            serverId: "srv-notion",
            toolName: "notion/query_database",
            maxConsecutiveFailures: 2,
          },
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    let invocations = 0;
    const poller = new McpToolDeltaPoller(db, {
      invokeTool: async () => {
        invocations += 1;
        throw new Error("MCP upstream 503");
      },
    });

    const f1 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(f1.ok).toBe(false);
    expect(f1.circuitOpen).toBe(false);
    expect(invocations).toBe(1);

    const f2 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(f2.ok).toBe(false);
    expect(f2.circuitOpen).toBe(true);
    expect(f2.circuit?.tripReason).toBe("consecutive-failures");
    expect(invocations).toBe(2);

    // 3rd poll is blocked immediately by the open circuit breaker (does NOT call MCP tool!)
    const f3 = await Effect.runPromise(poller.pollOnce(created.trigger));
    expect(f3.ok).toBe(false);
    expect(f3.circuitOpen).toBe(true);
    expect(invocations).toBe(2);

    // POST /api/triggers/:id/test-fire is strictly 0-token & read-only (does not advance cursor)
    const app = triggersRouter(db, { db }, {
      invokeMcpTool: async () => ({
        results: [{ id: "preview-1", last_edited_time: "2026-12-21T13:00:00Z" }],
      }),
    });
    const tfRes = await app.handle(
      new Request("http://localhost/api/triggers/trig-breaker/test-fire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(tfRes.status).toBe(200);
    const tfJson = (await tfRes.json()) as { ok: boolean; dryRun: boolean; readOnly: boolean; tokensUsed: number; matchedCount: number };
    expect(tfJson.ok).toBe(true);
    expect(tfJson.dryRun).toBe(true);
    expect(tfJson.readOnly).toBe(true);
    expect(tfJson.tokensUsed).toBe(0);
    expect(tfJson.matchedCount).toBe(1);
    expect(readTriggerCursor(db, "trig-breaker")).toBeNull();
  });
});
