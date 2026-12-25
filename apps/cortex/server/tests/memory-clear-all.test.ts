// Run: bun test apps/cortex/server/tests/memory-clear-all.test.ts --timeout 15000
//
// Bulk "clear all memory" for one agent (Autonomic): `MemoryInspector.clearAll` is the
// one service; `DELETE /api/memory/:agentId` (the route the Memory studio's
// "Clear all memory" button calls) is a thin wrapper over it. Both paths are pinned.
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryLayer,
  MemoryIdSchema,
  ProceduralMemoryService,
  SemanticMemoryService,
} from "@reactive-agents/memory";
import { applySchema } from "../db/schema.js";
import { memoryRouter } from "../api/memory.js";
import { MemoryInspector, type MemoryListing } from "../services/memory-inspector.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

const BASE = mkdtempSync(join(tmpdir(), "cortex-memory-clear-"));
const dbPathOf = (agentId: string): string => join(BASE, agentId, "memory.db");
const AGENT = "agent-clear";
const OTHER = "agent-keep";

// Tiny list limit: clearing 5 facts must still empty the store (batching, not one list call).
const inspector = new MemoryInspector(dbPathOf, { semantic: 2, procedural: 2, episodic: 10 });
const cortexDb = new Database(":memory:");
applySchema(cortexDb);
const app = memoryRouter(inspector, cortexDb);

const req = (method: string, path: string) => app.handle(new Request(`http://localhost${path}`, { method }));

async function seed(agentId: string, facts: number, workflows: number): Promise<void> {
  mkdirSync(join(BASE, agentId), { recursive: true });
  const now = new Date();
  await Effect.runPromise(
    Effect.gen(function* () {
      const s = yield* SemanticMemoryService;
      for (let i = 0; i < facts; i++) {
        yield* s.store({
          id: MemoryIdSchema.make(`${agentId}-sem-${i}`),
          agentId,
          content: `fact ${i}`,
          summary: `fact ${i}`,
          importance: 0.5,
          verified: false,
          tags: [],
          createdAt: now,
          updatedAt: now,
          accessCount: 0,
          lastAccessedAt: now,
        });
      }
      const p = yield* ProceduralMemoryService;
      for (let i = 0; i < workflows; i++) {
        yield* p.store({
          id: MemoryIdSchema.make(`${agentId}-proc-${i}`),
          agentId,
          name: `flow-${i}`,
          description: "d",
          pattern: "p",
          successRate: 0.5,
          useCount: 1,
          tags: [],
          createdAt: now,
          updatedAt: now,
        });
      }
    }).pipe(Effect.provide(createMemoryLayer("1", { agentId, dbPath: dbPathOf(agentId) }))),
  );
}

beforeEach(async () => {
  await inspector.disposeAll();
  rmSync(BASE, { recursive: true, force: true });
  await seed(AGENT, 5, 3);
  await seed(OTHER, 2, 1);
}, 30000);

afterAll(async () => {
  await inspector.disposeAll();
  cortexDb.close();
  rmSync(BASE, { recursive: true, force: true });
});

describe("clear all memory", () => {
  it("service: removes every fact and workflow of the agent, returns the counts, leaves other agents alone", async () => {
    const r = await inspector.clearAll(AGENT);
    expect(r).toEqual({ ok: true, value: { semantic: 5, procedural: 3 } });
    const mine = await inspector.list(AGENT);
    expect(mine.ok && mine.value.semantic).toEqual([]);
    expect(mine.ok && mine.value.procedural).toEqual([]);
    const theirs = await inspector.list(OTHER);
    expect(theirs.ok && theirs.value.semantic.length).toBe(2);
    expect(theirs.ok && theirs.value.procedural.length).toBe(1);
  }, 30000);

  it("route: DELETE /api/memory/:agentId calls the same service, returns counts and emits memory.clear", async () => {
    const events: string[] = [];
    installResourceEventEmitter((resource, action) => events.push(`${resource}:${action}`));
    try {
      const res = await req("DELETE", `/api/memory/${AGENT}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ cleared: true, semantic: 5, procedural: 3 });
    } finally {
      installResourceEventEmitter(null);
    }
    expect(events).toContain("memory:clear");
    const after = (await (await req("GET", `/api/memory/${AGENT}`)).json()) as MemoryListing;
    expect(after.semantic).toEqual([]);
    expect(after.procedural).toEqual([]);
  }, 30000);

  it("an agent without a database is 404 and no database is created", async () => {
    expect((await req("DELETE", "/api/memory/agent-none")).status).toBe(404);
    expect(existsSync(dbPathOf("agent-none"))).toBe(false);
  }, 30000);

  it("the route delegates to inspector.clearAll with no clearing logic of its own", () => {
    const src = readFileSync(join(import.meta.dir, "../api/memory.ts"), "utf8");
    expect(src).toContain("inspector.clearAll(");
  });
});
