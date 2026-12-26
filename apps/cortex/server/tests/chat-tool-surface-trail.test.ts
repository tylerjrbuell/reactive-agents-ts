// The run Inspector's Tool surface tab reads the kernel's ToolSurfaceResolvedEmitted event. This
// pins the real path: a chat turn runs (ChatSessionService, scripted model), Cortex ingests and
// stores the run's events, and ui-core's fold of the STORED events names the tools the model could
// call and gives a reason for every tool it could not.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Layer } from "effect";
import { foldToolSurface } from "@reactive-agents/ui-core";
import { applySchema } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";

let root: string;
let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-tool-surface-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db, { ingestLayer: CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive)) });
});
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

type StoredEvent = { readonly type: string; readonly payload: Record<string, unknown>; readonly ts: number };

const storedEvents = (runId: string): StoredEvent[] =>
  (db.prepare("SELECT type, payload, ts FROM cortex_events WHERE run_id = ? ORDER BY seq").all(runId) as { type: string; payload: string; ts: number }[]).map(
    (r) => ({ type: r.type, ts: r.ts, payload: JSON.parse(r.payload) as Record<string, unknown> }),
  );

async function untilStored(runId: string, type: string): Promise<StoredEvent[]> {
  for (let i = 0; i < 200; i++) {
    const events = storedEvents(runId);
    if (events.some((e) => e.type === type)) return events;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${runId} never stored ${type}`);
}

describe("a chat run's stored events carry the tool surface the Inspector shows", () => {
  it("lists the tools the model could call and the reason for each tool it could not", async () => {
    const dir = mkdtempSync(join(root, "chat-"));
    const sessionId = await svc.createSession({
      agentConfig: { provider: "test", strategy: "reactive", maxIterations: 4, tools: ["file-read", "web-search"], workspace: dir, testScenario: [{ text: "done" }] },
    });
    for await (const _ of svc.chatStream(sessionId, "say done")) void _;
    const started = db.prepare("SELECT run_id FROM cortex_events WHERE type = 'AgentStarted' AND session_id = ?").all(sessionId) as { run_id: string }[];
    expect(started).toHaveLength(1);
    const events = await untilStored(started[0]!.run_id, "AgentCompleted");

    const view = foldToolSurface(events);
    expect(view).toBeDefined();
    const callable = (view?.rows ?? []).filter((r) => r.status === "callable").map((r) => r.name);
    expect(callable).toContain("file-read");
    // every tool the model could not see has a reason on record
    for (const row of (view?.rows ?? []).filter((r) => r.status === "hidden")) expect(row.reason).toStartWith("hidden:");
  }, 30_000);
});
