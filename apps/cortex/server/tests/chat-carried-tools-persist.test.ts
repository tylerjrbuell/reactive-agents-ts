// Run: bun test apps/cortex/server/tests/chat-carried-tools-persist.test.ts --timeout 30000
//
// A rebuilt chat session (server restart, eviction) offers, at its first iteration, the tools
// earlier turns of the conversation discovered or used. Cortex rebuilds the agent session from
// storage, so before this persistence a tool an earlier turn used was hidden again and the model
// re-ran discover-tools (run 01M929DRKC3V0EHR7VMD0YDH9X). Cortex stores `session.carriedTools()`
// after each turn and passes it back as `initialCarriedTools` on rebuild; the framework owns the
// carry itself (packages/runtime/tests/seam-discovered-tools-carry.test.ts).
//
// RED-ON-CUT (verified):
//   - chat-session-service.ts persistTurn: drop `persistCarriedTools(...)` -> nothing is stored and
//     the rebuilt session's first request hides the tool.
//   - chat-session-state.ts sessionStateSeedOf: drop `initialCarriedTools` -> the list is stored but
//     the rebuilt session's first request hides the tool.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import type { AgentEvent } from "@reactive-agents/core";
import { applySchema } from "../db/schema.js";
import { getChatCarriedTools, setChatCarriedTools } from "../db/chat-carried-tools-queries.js";
import { getChatSession } from "../db/chat-queries.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { ChatSessionService } from "../services/chat-session-service.js";

let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});

afterAll(async () => {
  await svc.disposeAll();
  db.close();
});

/** Hidden at iteration 0 by an explicit `focusedTools` without it; turn 1 discovers it, then calls it. */
const HIDDEN = "file-read";

const config = {
  provider: "test",
  model: "test-model",
  enableTools: true,
  strategy: "reactive",
  maxIterations: 4,
  tools: [HIDDEN, "file-write"],
  rawConfig: { tools: { disclosure: "discover", focusedTools: ["file-write"] } },
  testScenario: [
    { toolCall: { name: "discover-tools", args: { query: "read a file" } } },
    { toolCall: { name: HIDDEN, args: { path: "/definitely/not/here.txt" } } },
    { text: "Done." },
  ],
};

type Subscribable = { subscribe: (fn: (e: AgentEvent) => void) => Promise<() => void> };
type Internal = {
  sessions: Map<string, { agent: unknown }>;
  getOrBuildSession: (id: string, cfg: Record<string, unknown>, stable?: string) => Promise<{ agent: unknown }>;
};

/** Build (and cache) the session from storage, then record the tool names each model request offers. */
async function rebuildAndWatch(id: string): Promise<{ offered: string[][]; stop: () => void }> {
  const row = getChatSession(db, id)!;
  const entry = await (svc as unknown as Internal).getOrBuildSession(id, normalizeCortexAgentConfig(row.agentConfig), row.stableAgentId);
  const offered: string[][] = [];
  const stop = await (entry.agent as Subscribable).subscribe((e) => {
    if (e._tag === "LLMExchangeEmitted") offered.push([...e.toolSchemaNames]);
  });
  return { offered, stop };
}

const drain = async (id: string, msg: string): Promise<void> => {
  for await (const _ of svc.chatStream(id, msg)) void _;
};

describe("chat sessions persist carried tools across a rebuild", () => {
  it("a tool turn 1 used is stored and offered on the rebuilt session's first request", async () => {
    const id = await svc.createSession({ name: "carry", agentConfig: config });
    const turn1 = await rebuildAndWatch(id);
    await drain(id, "Read the notes file.");
    turn1.stop();
    // Vacuity guard: the tool is hidden on a fresh session's first request.
    expect(turn1.offered[0]).toBeDefined();
    expect(turn1.offered[0]).not.toContain(HIDDEN);

    expect(getChatCarriedTools(db, id)).toContain(HIDDEN);

    await svc.disposeAll(); // the session is dropped; the next turn rebuilds it from the DB
    const turn2 = await rebuildAndWatch(id);
    await drain(id, "Read it again.");
    turn2.stop();
    expect(turn2.offered[0]).toContain(HIDDEN);
  }, 30_000);

  it("fork copies the stored carried tools; clear drops them", async () => {
    const id = await svc.createSession({ name: "carry-clear", agentConfig: config });
    setChatCarriedTools(db, id, [HIDDEN]);
    const fork = await svc.fork(id);
    expect(getChatCarriedTools(db, fork)).toEqual([HIDDEN]);
    await svc.clear(id);
    expect(getChatCarriedTools(db, id)).toEqual([]);
  });

  it("a missing, legacy (NULL) or corrupt value reads as no carried tools", async () => {
    expect(getChatCarriedTools(db, "no-such-session")).toEqual([]);
    const id = await svc.createSession({ name: "carry-corrupt", agentConfig: config });
    expect(getChatCarriedTools(db, id)).toEqual([]);
    db.prepare(`UPDATE cortex_chat_sessions SET carried_tools_json = ? WHERE session_id = ?`).run("{not json", id);
    expect(getChatCarriedTools(db, id)).toEqual([]);
    db.prepare(`UPDATE cortex_chat_sessions SET carried_tools_json = ? WHERE session_id = ?`).run('["a", 3, ""]', id);
    expect(getChatCarriedTools(db, id)).toEqual(["a"]);
  });
});
