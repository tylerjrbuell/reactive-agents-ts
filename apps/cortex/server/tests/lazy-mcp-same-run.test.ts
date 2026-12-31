/**
 * A tool of an MCP server loaded during a run with `load_mcp_server` is on the model's tool list on
 * the next model call and callable in that same run, and the session's posture still decides whether
 * the call may run.
 *
 * Cortex allows such a server's tools with one `<server>/*` entry, so these tests go through that
 * real entry: `ChatSessionService` → `buildCortexAgent` → engine → a real stdio MCP server. Only
 * the model is scripted. The server logs its launch and every call it receives, so "ran" and
 * "never ran" are read from the server process, not from chat events. The tool list is read from the
 * run's own trace file.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { loadTrace, type TraceEvent } from "@reactive-agents/trace";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import type { ToolPosture } from "../services/tool-posture.js";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { heldToolCalls } from "../services/chat-paused-leg.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { readRunTraceFile } from "../services/run-trace-file.js";

const FIXTURE = join(import.meta.dir, "fixtures", "malformed-schema-mcp-server.ts");

let root: string;
let traceDir: string;
let prevTraceDir: string | undefined;
const opened: { readonly svc: ChatSessionService; readonly db: Database }[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-lazy-mcp-"));
  traceDir = mkdtempSync(join(root, "traces-"));
  prevTraceDir = process.env.CORTEX_TRACE_DIR;
  process.env.CORTEX_TRACE_DIR = traceDir;
});
afterAll(async () => {
  for (const { svc, db } of opened) {
    await svc.disposeAll();
    db.close();
  }
  if (prevTraceDir === undefined) delete process.env.CORTEX_TRACE_DIR;
  else process.env.CORTEX_TRACE_DIR = prevTraceDir;
  rmSync(root, { recursive: true, force: true });
});

/** The finished run's trace events. The recorder flushes after the run, so wait for its last event. */
async function traceOf(runId: string): Promise<readonly TraceEvent[]> {
  let text = "";
  for (let i = 0; i < 100 && !text.includes('"run-completed"'); i++) {
    await Bun.sleep(50);
    text = readRunTraceFile(runId, [traceDir]) ?? "";
  }
  expect(text).toContain('"run-completed"');
  return (await loadTrace({ text })).events;
}

type Completed = Extract<ChatStreamEvent, { _tag: "ToolCallCompleted" }>;
const completedCalls = (events: readonly ChatStreamEvent[], toolName: string): Completed[] =>
  events.filter((e): e is Completed => e._tag === "ToolCallCompleted" && e.toolName === toolName);

// The message never names the tool, so nothing can put it on the tool list by name.
const MESSAGE = "Use the matrix server to send it hello.";
const REPLY = "The matrix server replied.";

/**
 * A chat session on its own desk with the `matrix` server registered but not connected, and a model
 * scripted to load the server, call `matrix/echo`, then answer.
 */
async function matrixSession(
  toolPosture: ToolPosture,
  durableRuns: (dir: string) => Record<string, unknown>,
  extraConfig?: Record<string, unknown>,
) {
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
      durableRuns: durableRuns(dir),
      ...(extraConfig ?? {}),
      testScenario: [
        // An agent rebuilt for the approval starts this script over: with the server's output in hand it answers.
        // The answer never repeats that output, so `echo:hello` in an event can only come from the server.
        { match: "echo:hello", text: REPLY },
        { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "matrix" } } },
        { text: "Calling.", toolCall: { name: "matrix/echo", args: { text: "hello" } } },
        { text: REPLY },
      ],
    },
  });
  return { db, svc, id, serverLog };
}

/**
 * One turn that waits live for its approval (durable runs off), so the whole run is one stream and one
 * trace. The approval is given from the desk registry, as the approve route does; `callsWhenAsked` is
 * what the server had received then.
 */
async function loadThenEcho(toolPosture: ToolPosture, extraConfig?: Record<string, unknown>) {
  const { db, svc, id, serverLog } = await matrixSession(toolPosture, () => ({ enabled: false }), extraConfig);
  const events: ChatStreamEvent[] = [];
  const asked: { readonly toolName: string; readonly args: unknown; readonly callsWhenAsked: readonly string[] }[] = [];
  for await (const e of svc.chatStream(id, MESSAGE)) {
    events.push(e);
    if (e._tag !== "ApprovalRequested") continue;
    asked.push({ toolName: e.toolName, args: e.args, callsWhenAsked: serverLog() });
    expect(await durableApprovals.decide(e.runId, "approved")).toEqual({ ok: true });
  }
  // The server was loaded by this run, so a missing or refused call is not a missing server.
  expect(completedCalls(events, "load_mcp_server").map((e) => e.success)).toEqual([true]);
  const runId = getChatTurns(db, id).find((t) => t.role === "assistant")?.runId;
  return { events, asked, serverLog: serverLog(), runId: runId ?? "" };
}

/** One turn on the default durable path: the model loads the server and the run is held on `matrix/echo`. */
async function pauseOnEcho() {
  // No `enabled`: durable runs are on by default. `dir` only keeps their store out of the real one.
  const session = await matrixSession("auto", (dir) => ({ dir: join(dir, "durable") }));
  const events: ChatStreamEvent[] = [];
  for await (const e of session.svc.chatStream(session.id, MESSAGE)) events.push(e);
  // What a restart reads to connect the servers this turn loaded, stored by the pause itself.
  expect(heldToolCalls(session.db, session.id)).toMatchObject([
    { name: "load_mcp_server", args: { server: "matrix" }, result: expect.stringContaining('"loaded":true') },
    { name: "matrix/echo" },
  ]);
  const paused = events.at(-1);
  expect(paused).toMatchObject({ _tag: "StreamCompleted", pendingApproval: { toolName: "matrix/echo", args: { text: "hello" } } });
  expect(session.serverLog()).toEqual(["start"]);
  return { ...session, runId: (paused?._tag === "StreamCompleted" && paused.pendingApproval?.runId) || "" };
}

/** Approve the held run on `svc` as the approve route does, and follow it to its end. */
async function approve(svc: ChatSessionService, id: string, runId: string): Promise<ChatStreamEvent[]> {
  const started = await svc.approvals.startResolve(id, runId, "approved");
  if (!started.ok) throw new Error(started.message);
  const events: ChatStreamEvent[] = [];
  for await (const e of started.events) events.push(e);
  return events;
}

const echoCalls = (log: readonly string[]): string[] => log.filter((line) => line.startsWith("call:"));

describe("a server loaded with load_mcp_server, in the same Cortex chat run", () => {
  it("auto posture: its tool waits for approval, then the resumed run calls it on the server once", async () => {
    const { svc, id, runId, serverLog } = await pauseOnEcho();
    const events = await approve(svc, id, runId);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: true, result: expect.stringContaining("echo:hello") }]);
    expect(events.at(-1)).toMatchObject({ _tag: "StreamCompleted", output: REPLY });
    expect(echoCalls(serverLog())).toEqual(["call:echo"]);
  }, 60_000);

  it("auto posture: an approval given after a Cortex restart still reaches the server once", async () => {
    const { db, svc, id, runId, serverLog } = await pauseOnEcho();
    await svc.disposeAll();
    const restarted = new ChatSessionService(db);
    opened.push({ svc: restarted, db });
    const events = await approve(restarted, id, runId);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: true, result: expect.stringContaining("echo:hello") }]);
    expect(events.at(-1)).toMatchObject({ _tag: "StreamCompleted", output: REPLY });
    expect(echoCalls(serverLog())).toEqual(["call:echo"]);
  }, 60_000);

  it("auto posture: a run that waits live for the approval calls it on the server", async () => {
    const { events, asked, serverLog } = await loadThenEcho("auto");
    expect(asked).toEqual([{ toolName: "matrix/echo", args: { text: "hello" }, callsWhenAsked: ["start"] }]);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: true, result: expect.stringContaining("echo:hello") }]);
    expect(serverLog).toEqual(["start", "call:echo"]);
  }, 60_000);

  it("auto posture: its tools are on the next model call's tool list, though the pinned tools already pass the budget", async () => {
    // Explicit auto disclosure + tight schemaBudget so compact pinned tools (~1.6k tokens) exceed the budget and exercise the Rule 3c overrun disclosure path.
    const trace = await traceOf((await loadThenEcho("auto", { rawConfig: { tools: { disclosure: "auto", schemaBudget: 1200 } } })).runId);
    const loadedTools = ["matrix/echo", "matrix/run_funnel"];
    const loadedAt = trace.findIndex((e) => e.kind === "tool-call-end" && e.toolName === "load_mcp_server");
    expect(loadedAt).toBeGreaterThan(-1);

    const before = trace.slice(0, loadedAt).find((e) => e.kind === "tool-surface-resolved");
    expect(before?.visible).toContain("load_mcp_server");
    expect(before?.visible.filter((name) => loadedTools.includes(name))).toEqual([]);

    // The very next list. A later one proves nothing: a tool that has run is always listed.
    const after = trace.slice(loadedAt).find((e) => e.kind === "tool-surface-resolved");
    const allocation = after?.allocation;
    const pinned = (allocation?.entries ?? []).filter((e) => e.reason === "pinned").reduce((n, e) => n + e.tokens, 0);
    // Without this the loaded tools would fit anyway and the test would prove nothing.
    expect(pinned).toBeGreaterThan(allocation?.budget ?? Infinity);
    expect(after?.visible).toEqual(expect.arrayContaining(loadedTools));
    expect((allocation?.spent ?? Infinity) - pinned).toBeLessThanOrEqual(1500);

    // What was sent to the model, by wire name.
    const nextCall = trace.slice(loadedAt).find((e) => e.kind === "llm-exchange");
    expect(nextCall?.toolSchemas?.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["matrix_echo", "matrix_run_funnel"]));
  }, 60_000);

  it("read-only posture: its tool, with no declared read effect, is refused and never reaches the server", async () => {
    const { events, asked, serverLog } = await loadThenEcho("read-only");
    expect(asked).toEqual([]);
    expect(completedCalls(events, "matrix/echo")).toMatchObject([{ success: false, error: expect.stringContaining("read-only tool posture") }]);
    expect(serverLog).toEqual(["start"]);
  }, 60_000);
});
