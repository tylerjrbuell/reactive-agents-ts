/**
 * End to end: a custom toolset that names individual MCP tools (`server/tool`) connects its server
 * but exposes only those tools; a whole-server toolset exposes all of them. The framework's
 * allow-list rule does the filtering (`mcp-allowlist.ts`); this pins that Cortex hands it the
 * right names and no other path widens them.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { ChatStreamEvent as AgentStreamEvent } from "../services/chat-detached-turn.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { insertToolset } from "../db/toolset-queries.js";
import { useToolsetDatabase } from "../services/custom-toolsets.js";
import { ChatSessionService } from "../services/chat-session-service.js";

const DB_PATH = tmpDbPath("toolset-mcp-granular");
const FIXTURE = join(import.meta.dir, "fixtures", "malformed-schema-mcp-server.ts");
const MCP_ID = "granular-fixture";

let db: ReturnType<typeof openDatabase>;
let svc: ChatSessionService;

beforeAll(() => {
  db = openDatabase(DB_PATH);
  insertMcpServer(db, MCP_ID, { name: "matrix", transport: "stdio", command: "bun", args: [FIXTURE] });
  insertToolset(db, { name: "echo-only", tools: ["matrix/echo"], mcpServerIds: [MCP_ID] });
  insertToolset(db, { name: "whole-matrix", tools: [], mcpServerIds: [MCP_ID] });
  useToolsetDatabase(db);
  svc = new ChatSessionService(db);
});
afterAll(() => {
  useToolsetDatabase(null);
  db.close();
  rmDbFiles(DB_PATH);
});

/** Run one scripted turn that calls `tool` (args fit both fixture tools); returns whether the call completed successfully. */
async function call(toolset: string, tool: string): Promise<boolean> {
  const id = await svc.createSession({
    name: "granular",
    agentConfig: {
      provider: "test",
      model: "test-model",
      enableTools: true,
      askBeforeRiskyTools: false,
      strategy: "reactive",
      tools: [toolset],
      maxIterations: 6,
      testScenario: [
        { match: "use the tool", toolCall: { name: tool, args: tool.endsWith("echo") ? { text: "hello" } : { steps: "a,b" } } },
        { match: "echo:", text: "Tool answered." },
        { text: "Fallback reply." },
      ],
    },
  });
  const events: AgentStreamEvent[] = [];
  for await (const e of svc.chatStream(id, "Please use the tool with hello.")) events.push(e);
  return events.some((e) => e._tag === "ToolCallCompleted" && e.toolName === tool && e.success === true);
}

describe("toolset granular MCP selection reaches the agent", () => {
  it("a chosen tool of a granular toolset is callable", async () => {
    expect(await call("echo-only", "matrix/echo")).toBe(true);
  }, 60_000);

  it("a tool of that server the toolset did not choose is not exposed", async () => {
    expect(await call("echo-only", "matrix/run_funnel")).toBe(false);
  }, 60_000);

  it("a whole-server toolset exposes every tool of the server", async () => {
    expect(await call("whole-matrix", "matrix/run_funnel")).toBe(true);
    expect(await call("whole-matrix", "matrix/echo")).toBe(true);
  }, 60_000);
});
