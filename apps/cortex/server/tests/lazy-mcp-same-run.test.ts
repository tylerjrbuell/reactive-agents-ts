/**
 * A tool of an MCP server loaded during a run with `load_mcp_server` is callable in that same run,
 * and the session's posture still decides whether the call may run.
 *
 * Cortex allows such a server's tools with one `<server>/*` entry, so these tests go through that
 * real entry: `ChatSessionService` → `buildCortexAgent` → engine → a real stdio MCP server. Only
 * the model is scripted. The server logs its launch and every call it receives, so "ran" and
 * "never ran" are read from the server process, not from chat events.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import type { ToolPosture } from "../services/tool-posture.js";
import { applySchema } from "../db/schema.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { durableApprovals } from "../services/durable-approvals.js";

const FIXTURE = join(import.meta.dir, "fixtures", "malformed-schema-mcp-server.ts");

let root: string;
const opened: { readonly svc: ChatSessionService; readonly db: Database }[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-lazy-mcp-"));
});
afterAll(async () => {
  for (const { svc, db } of opened) {
    await svc.disposeAll();
    db.close();
  }
  rmSync(root, { recursive: true, force: true });
});

type Completed = Extract<ChatStreamEvent, { _tag: "ToolCallCompleted" }>;
const completedCalls = (events: readonly ChatStreamEvent[], toolName: string): Completed[] =>
  events.filter((e): e is Completed => e._tag === "ToolCallCompleted" && e.toolName === toolName);

/**
 * One chat turn on its own desk with the `matrix` server registered but not connected. The model
 * loads the server, then calls `matrix/echo`. An approval the run asks for is approved from the
 * desk registry, as the approve route does; `callsWhenAsked` is what the server had received then.
 */
async function loadThenEcho(toolPosture: ToolPosture) {
  const dir = mkdtempSync(join(root, `${toolPosture}-`));
  const logFile = join(dir, "server.log");
  const serverLog = (): string[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : []);
  const db = new Database(":memory:");
  applySchema(db);
  insertMcpServer(db, "srv-matrix", { name: "matrix", transport: "stdio", command: "bun", args: [FIXTURE, logFile] });
  const svc = new ChatSessionService(db);
  opened.push({ svc, db });
  const id = await svc.createSession({
    name: "lazy",
    agentConfig: {
      provider: "test",
      model: "test-model",
      toolPosture,
      strategy: "reactive",
      maxIterations: 6,
      // Off, so the run waits live for the approval. The default durable pause is NOT covered here:
      // resuming it after a server was loaded in the run fails with `DurableConfigMismatchError`.
      durableRuns: { enabled: false },
      testScenario: [
        { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "matrix" } } },
        { text: "Calling.", toolCall: { name: "matrix/echo", args: { text: "hello" } } },
        // Never repeats the server's output, so `echo:hello` in an event can only come from the server.
        { text: "The matrix server replied." },
      ],
    },
  });
  const events: ChatStreamEvent[] = [];
  const asked: { readonly toolName: string; readonly args: unknown; readonly callsWhenAsked: readonly string[] }[] = [];
  // The message never names the tool, so nothing can put it on the tool list by name.
  for await (const e of svc.chatStream(id, "Use the matrix server to send it hello.")) {
    events.push(e);
    if (e._tag !== "ApprovalRequested") continue;
    asked.push({ toolName: e.toolName, args: e.args, callsWhenAsked: serverLog() });
    expect(await durableApprovals.decide(e.runId, "approved")).toEqual({ ok: true });
  }
  // The server was loaded by this run, so a missing or refused call is not a missing server.
  expect(completedCalls(events, "load_mcp_server").map((e) => e.success)).toEqual([true]);
  return { events, asked, serverLog: serverLog() };
}

describe("a server loaded with load_mcp_server, in the same Cortex chat run", () => {
  it("auto posture: its tool waits for approval, then runs on the server", async () => {
    const { events, asked, serverLog } = await loadThenEcho("auto");
    expect(asked).toEqual([{ toolName: "matrix/echo", args: { text: "hello" }, callsWhenAsked: ["start"] }]);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: true, result: expect.stringContaining("echo:hello") }]);
    expect(serverLog).toEqual(["start", "call:echo"]);
  }, 60_000);

  it("read-only posture: its tool, with no declared read effect, is refused and never reaches the server", async () => {
    const { events, asked, serverLog } = await loadThenEcho("read-only");
    expect(asked).toEqual([]);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: false, error: expect.stringContaining("read-only tool posture") }]);
    expect(serverLog).toEqual(["start"]);
  }, 60_000);
});
