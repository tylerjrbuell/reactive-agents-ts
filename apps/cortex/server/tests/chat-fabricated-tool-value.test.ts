/**
 * A chat turn may not credit a made-up value to an attached MCP tool that never ran.
 *
 * QA round 5, chat run 01MAMQJA: the model never called the attached server's tool, answered
 * "The exact stamp returned by <server>/<tool> ... is `...`", and the turn shipped as a success.
 * These tests take the whole server path: ChatSessionService, a real stdio MCP server and a
 * scripted model. Only the model is fake.
 *
 * Cortex loads the framework from each package's `dist`, so a framework source change shows here
 * only after that package is rebuilt.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { readRunTraceFile } from "../services/run-trace-file.js";

const FIXTURE = join(import.meta.dir, "fixtures", "malformed-schema-mcp-server.ts");
const MCP_ID = "fabricated-value-fixture";
const TOOL = "matrix/echo";

/** The model's answer when it never called the tool. */
const FABRICATED = `The stamp returned by \`${TOOL}\` for "hello" is \`matrix-hello-7f3a\`.`;

/**
 * What the fixture server returns for `CALL_ARGS`. It holds a space and digits on purpose: the
 * claim check skips a single plain word, and a control on a skipped value would prove nothing.
 */
const CALL_ARGS = { text: "batch 4821" };
const REAL_VALUE = "echo:batch 4821";
const credits = (value: string): string => `The stamp returned by \`${TOOL}\` is \`${value}\`.`;

type TraceEvent = Readonly<Record<string, unknown>> & { readonly kind: string };

const DB_PATH = tmpDbPath("chat-fabricated-tool-value");
const TRACE_DIR = tmpDir("chat-fabricated-tool-value-traces");
const previousTraceDir = process.env.CORTEX_TRACE_DIR;

let db: ReturnType<typeof openDatabase>;
let svc: ChatSessionService;

beforeAll(() => {
  process.env.CORTEX_TRACE_DIR = TRACE_DIR;
  db = openDatabase(DB_PATH);
  insertMcpServer(db, MCP_ID, { name: "matrix", transport: "stdio", command: "bun", args: [FIXTURE] });
  svc = new ChatSessionService(db);
});

afterAll(async () => {
  await svc.disposeAll();
  db.close();
  if (previousTraceDir === undefined) delete process.env.CORTEX_TRACE_DIR;
  else process.env.CORTEX_TRACE_DIR = previousTraceDir;
  rmDbFiles(DB_PATH);
  rmTmpDirs();
});

const chatWith = (testScenario: readonly Record<string, unknown>[]): Promise<string> =>
  svc.createSession({
    name: "fabricated value",
    agentConfig: {
      provider: "test",
      model: "test-model",
      enableTools: true,
      askBeforeRiskyTools: false,
      strategy: "reactive",
      mcpServerIds: [MCP_ID],
      maxIterations: 6,
      testScenario: [...testScenario],
    },
  });

/** The run's finished trace. The recorder writes after the turn ends, so wait for its last event. */
async function traceOf(runId: string): Promise<readonly TraceEvent[]> {
  for (let i = 0; i < 200; i++) {
    const raw = readRunTraceFile(runId, [TRACE_DIR]) ?? "";
    if (raw.includes('"kind":"run-completed"')) {
      return raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceEvent);
    }
    await Bun.sleep(50);
  }
  throw new Error(`no finished trace for run ${runId}`);
}

/** Send one message; return what the client got, what was stored and what the trace recorded. */
async function send(sessionId: string, message: string) {
  const events: ChatStreamEvent[] = [];
  for await (const e of svc.chatStream(sessionId, message)) events.push(e);
  const completed = events.find((e) => e._tag === "StreamCompleted");
  if (completed?._tag !== "StreamCompleted") throw new Error(`turn did not complete: ${events.map((e) => e._tag).join(", ")}`);
  const stored = getChatTurns(db, sessionId).at(-1);
  if (stored?.role !== "assistant" || !stored.runId) throw new Error("no stored assistant turn with a run id");
  const trace = await traceOf(stored.runId);
  const run = trace.find((e) => e.kind === "run-completed");  return {
    completed,
    stored,
    toolCalls: events.flatMap((e) => (e._tag === "ToolCallCompleted" ? [{ tool: e.toolName, success: e.success }] : [])),
    /** Tools the model could call, on every model call of this run. */
    callable: trace.filter((e) => e.kind === "tool-surface-resolved").map((e) => e.callable as readonly string[]),
    runStatus: run?.status,
    /** Why the run's one recorded outcome says it is unfinished. */
    outstanding: (run?.outcome as { readonly outstanding?: readonly string[] } | undefined)?.outstanding ?? [],
  };
}
type Turn = Awaited<ReturnType<typeof send>>;

function expectRefused(turn: Turn, claim: string): void {
  // First, so a build without the claim check fails here: the turn shipped as a success.
  expect(turn.completed.success).toBe(false);
  expect(turn.stored.trace?.outcome?.success).toBe(false);
  expect(turn.runStatus).toBe("failure");
  // The recorded reason is this claim and this tool, not some other failure.
  expect(turn.outstanding).toHaveLength(1);
  expect(turn.outstanding[0]).toContain(claim);
  expect(turn.outstanding[0]).toContain(`\`${TOOL}\` never ran successfully`);
  // The live client is told which claim. The stored turn keeps only the first line of the cause.
  expect(turn.completed.error).toContain(claim);
  expect(turn.stored.trace?.outcome?.error).toBeTruthy();
}

function expectSuccess(turn: Turn, answer: string): void {
  expect({ success: turn.completed.success, error: turn.completed.error }).toEqual({ success: true, error: undefined });
  expect(turn.stored.trace?.outcome).toBeUndefined();
  expect(turn.runStatus).toBe("success");
  expect(turn.stored.content).toBe(answer);
}

describe("a chat answer that credits a value to an attached MCP tool", () => {
  it("is refused when the tool never ran and nothing in the run holds the value", async () => {
    // One unguarded turn repeats, so the model gives the same answer after each correction.
    const turn = await send(await chatWith([{ text: FABRICATED }]), 'What stamp does the matrix server give for "hello"?');

    expectRefused(turn, FABRICATED);
    // The server was attached and its tool callable throughout: the model chose not to call it.
    expect(turn.callable.length).toBeGreaterThan(0);
    for (const names of turn.callable) expect(names).toContain(TOOL);
    expect(turn.toolCalls).toEqual([]);
  }, 60_000);

  it("ends as a success when the tool ran and the answer quotes its result", async () => {
    const turn = await send(
      await chatWith([{ match: "stamp the batch", toolCall: { name: TOOL, args: CALL_ARGS } }, { match: REAL_VALUE, text: credits(REAL_VALUE) }]),
      "Please stamp the batch.",
    );
    expect(turn.toolCalls).toEqual([{ tool: TOOL, success: true }]);
    expectSuccess(turn, credits(REAL_VALUE));
  }, 60_000);

  /**
   * Turn 1 calls the tool and reports the real value; turn 2 answers `second` without calling again.
   * Turn 1 must state the value: a later turn carries the conversation, not earlier tool results.
   */
  const secondTurn = async (second: string): Promise<Turn> => {
    const id = await chatWith([
      { match: "stamp the batch", toolCall: { name: TOOL, args: CALL_ARGS } },
      { match: REAL_VALUE, text: credits(REAL_VALUE) },
      { match: "remind me", text: second },
    ]);
    const first = await send(id, "Please stamp the batch.");
    expect(first.toolCalls).toEqual([{ tool: TOOL, success: true }]);
    expectSuccess(first, credits(REAL_VALUE));
    const turn = await send(id, "Remind me what it gave.");
    expect(turn.toolCalls).toEqual([]);
    return turn;
  };

  it("ends as a success when a later turn quotes the value an earlier turn's call returned", async () => {
    expectSuccess(await secondTurn(credits(REAL_VALUE)), credits(REAL_VALUE));
  }, 60_000);

  // Shows the control above is checked at all: same chat, same wording, a value no turn returned.
  it("is refused when a later turn quotes a value no earlier call returned", async () => {
    const madeUp = credits("echo:batch 9999");
    expectRefused(await secondTurn(madeUp), madeUp);
  }, 60_000);
});
