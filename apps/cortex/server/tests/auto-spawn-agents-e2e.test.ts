/**
 * The Turn-0 tool surface of a Cortex chat, read off the model request itself: the params come from
 * `buildChatAgentParams`, the agent from `cortexAgentBuilder`, and a recording LLM keeps every
 * `CompletionRequest` the kernel sends. Zero tokens, no live model.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Layer } from "effect";
import { LLMService, TestLLMService, type CompletionRequest, type TestTurn } from "@reactive-agents/llm-provider";
import { applySchema } from "../db/schema.js";
import type { AgentEvent } from "@reactive-agents/core";
import { createChatSession, getChatSession, setChatMode } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { applyDefaultChatPosture } from "../services/chat-tool-params.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { CortexTurnPinState } from "../services/cortex-chat-extensions.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { CORTEX_SYSTEM_LINE } from "../ops/cortex-chat-tool.js";
import { cortexRunsPostBody } from "../../ui/src/lib/cortex-runs-post-body.js";
import { defaultConfig } from "../../ui/src/lib/types/agent-config.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const MCP_SERVERS = ["context7", "github", "linear", "notion", "playwright", "postgres", "sentry", "slack"];

/** What every default Auto / Answer-for-me chat shows, before the Cortex tool and `load_mcp_server`. */
const CORE = [
  "file-edit", "file-read", "file-write", "grep", "list-directory", "manage-agents",
  "shell-execute", "spawn-agents", "web-search",
];

type SessionInternals = {
  getOrBuildSession: (id: string, cfg: Record<string, unknown>, stable?: string) => Promise<{
    agent: { subscribe: (fn: (e: AgentEvent) => void) => Promise<() => void> };
  }>;
};

/** Register enabled, unloaded MCP servers with five cached tools each. */
function addMcpServers(db: Database, names: readonly string[]): void {
  for (const name of names) {
    insertMcpServer(db, `srv-${name}`, { name, transport: "stdio", command: "echo", args: [] });
    replaceMcpCachedTools(db, `srv-${name}`, [1, 2, 3, 4, 5].map((n) => ({
      toolName: `${name}/tool-${n}`,
      description: `Tool ${n} of the ${name} server`,
      inputSchema: { type: "object", properties: { query: { type: "string", description: "What to look up" } }, required: ["query"] },
    })));
  }
}

interface Opts {
  readonly cortexOps?: boolean;
  readonly mcpServers?: readonly string[];
  readonly skill?: string;
  readonly mode?: "plan";
  readonly pins?: readonly string[];
  readonly scenario?: TestTurn[];
  /** MCP servers an earlier turn of the session already loaded. */
  readonly loaded?: readonly string[];
  /** A workspace the caller owns; by default each run gets its own. */
  readonly workspace?: string;
}

/** Run one scripted turn and return every think request the model got. */
async function requestsOf(agentConfig: Record<string, unknown>, opts: Opts = {}): Promise<CompletionRequest[]> {
  const db = new Database(":memory:");
  applySchema(db);
  const workspace = opts.workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), "cortex-turn0-ws-"));
  const ops = opts.cortexOps === false ? undefined : makeTestCortexOpDeps({ db });
  const sink: CompletionRequest[] = [];
  try {
    addMcpServers(db, opts.mcpServers ?? []);
    if (opts.skill) {
      const dir = path.join(workspace, ".agents", "skills", opts.skill);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${opts.skill}\ndescription: Sample test skill.\n---\n# ${opts.skill}\n`);
    }
    const config = normalizeCortexAgentConfig(applyDefaultChatPosture({
      ...agentConfig, provider: "test", model: "test-model", workspace,
    }));
    const sessionId = createChatSession(db, { name: "turn0", agentConfig: config });
    if (opts.mode) setChatMode(db, sessionId, opts.mode);
    const mcpLazy = new McpLazyTurnState();
    for (const name of opts.loaded ?? []) mcpLazy.load(sessionId, `srv-${name}`);
    const cortexTurnPins = new CortexTurnPinState();
    if (opts.pins?.length) {
      await cortexTurnPins.prepare(sessionId, config, {
        pins: opts.pins,
        attached: ops !== undefined,
        evict: async () => {},
      });
    }
    const params = buildChatAgentParams({
      db,
      sessionId,
      agentConfig: config,
      stableAgentId: undefined,
      cortexTurnPins,
      mcpLazy,
      sessionControl: undefined,
      cortexOps: ops?.deps,
      onLazyMcpLoaded: () => {},
      hydrateMcpServer: async () => ({ ok: true, serverName: "context7", tools: ["context7/tool-1"] }),
    });
    const model = TestLLMService([...(opts.scenario ?? [{ text: "FINAL ANSWER: done." }])]);
    const record = (request: CompletionRequest): void => {
      if (request.purpose === undefined || request.purpose === "think") sink.push(request);
    };
    const recording = Layer.succeed(LLMService, {
      ...model,
      complete: (request: CompletionRequest) => (record(request), model.complete(request)),
      stream: (request: CompletionRequest) => (record(request), model.stream(request)),
    } as typeof LLMService.Service);
    // `mcpConfigs` of a server restored as loaded would start a real process.
    const { mcpConfigs: _unstarted, ...rest } = params;
    const agent = await (await cortexAgentBuilder({ ...rest, tracing: false, durableRuns: { enabled: false } }))
      .withReplayLLM(recording)
      .build();
    try {
      await agent.run("What can you do here?");
    } finally {
      await agent.dispose();
    }
    expect(sink.length).toBeGreaterThan(0);
    return sink;
  } finally {
    ops?.close();
    db.close();
    if (opts.workspace === undefined) fs.rmSync(workspace, { recursive: true, force: true });
  }
}

const namesOf = (request: CompletionRequest): string[] => (request.tools ?? []).map((t) => t.name).sort();
const turn0 = async (agentConfig: Record<string, unknown>, opts?: Opts): Promise<string[]> =>
  namesOf((await requestsOf(agentConfig, opts))[0]!);

/**
 * What `freshChatPayload` (`ui/src/lib/chat-defaults.ts`, pinned by `chat-defaults.test.ts`) sends.
 * Mirrored because that module pulls `$lib` aliases the server typecheck cannot resolve.
 */
const freshPayload = (): Record<string, unknown> => {
  const { prompt: _prompt, ...typed } = cortexRunsPostBody("", {
    ...defaultConfig(),
    memory: { working: false, episodic: false, semantic: false },
    metaTools: { enabled: true, brief: false, find: false, pulse: false, recall: false, harnessSkill: false, todo: false },
  });
  return { ...typed, toolPosture: "auto", enableTools: true, autoName: true, streamReasoningSteps: false };
};

describe("Turn-0 surface of a default Cortex chat", () => {
  it("freshChatPayload with 8 lazy MCP servers: one flat surface without cortex, at or under 3,000 estimated tokens", async () => {
    const [request] = await requestsOf(freshPayload(), { mcpServers: MCP_SERVERS });
    expect(namesOf(request!)).toEqual([...CORE, "load_mcp_server"].sort());
    expect(namesOf(request!)).not.toContain("cortex");
    expect(namesOf(request!)).toEqual(expect.arrayContaining(["spawn-agents", "manage-agents"]));

    // The MCP directory is one system line; the loader names the same servers as an enum.
    const system = request!.systemPrompt ?? "";
    expect(system.split("MCP servers: ").length - 1).toBe(1);
    expect(system).toContain(`MCP servers: ${MCP_SERVERS.join(", ")}.`);
    expect(system).not.toContain(CORTEX_SYSTEM_LINE);
    const wire = JSON.stringify({ system, messages: request!.messages, tools: request!.tools });
    expect(JSON.stringify(request!.tools!.find((t) => t.name === "load_mcp_server"))).toContain(JSON.stringify(MCP_SERVERS));
    for (const gone of ["discover-tools", "recall", "Pre-Act", "Orientation", "Activate the cortex skill", "aliases"]) {
      expect(wire).not.toContain(gone);
    }

    // Decision rule (fixed before measuring): ceil(chars / 4) of each part, pass at a sum <= 3,000.
    const est = (value: string): number => Math.ceil(value.length / 4);
    const tokens = {
      system: est(system),
      messages: est(JSON.stringify(request!.messages)),
      tools: est(JSON.stringify(request!.tools)),
    };
    if (process.env.TURN0_BREAKDOWN) {
      console.log(JSON.stringify({ tokens, perTool: request!.tools!.map((t) => [t.name, est(JSON.stringify(t))]) }));
    }
    expect(tokens.system + tokens.messages + tokens.tools).toBeLessThanOrEqual(3_000);
  }, 15_000);

  it("a real turn through ChatSessionService ships the same surface: no cortex, no MCP tool or index of its own", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    addMcpServers(db, MCP_SERVERS);
    const ops = makeTestCortexOpDeps({ db });
    const svc = new ChatSessionService(db);
    svc.attachCortexOps(ops.deps);
    try {
      const id = await svc.createSession({
        name: "turn0-live",
        agentConfig: { ...freshPayload(), provider: "test", model: "test-model", testScenario: [{ text: "FINAL ANSWER: done." }] },
      });
      const row = getChatSession(db, id)!;
      const entry = await (svc as unknown as SessionInternals).getOrBuildSession(
        id, normalizeCortexAgentConfig(row.agentConfig), row.stableAgentId,
      );
      const exchanges: Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>[] = [];
      const stop = await entry.agent.subscribe((e) => {
        if (e._tag === "LLMExchangeEmitted") exchanges.push(e);
      });
      for await (const _ of svc.chatStream(id, "What can you do here?")) void _;
      stop();
      const first = exchanges[0]!;
      expect([...first.toolSchemaNames].sort()).toEqual([...CORE, "load_mcp_server"].sort());
      const text = JSON.stringify([first.systemPrompt, first.messages]);
      expect(text.split("MCP servers: ").length - 1).toBe(1);
      for (const leaked of ["context7/", "tool-1", "discover-tools", "Orientation"]) expect(text).not.toContain(leaked);
      expect(Math.ceil((first.systemPrompt ?? "").length / 4)).toBeLessThanOrEqual(350);
    } finally {
      await svc.disposeAll();
      ops.close();
      db.close();
    }
  }, 30_000);

  it("Answer for me ships the same surface; without MCP servers it is the core alone", async () => {
    expect(await turn0({ toolPosture: "answer-for-me" }, { mcpServers: MCP_SERVERS })).toEqual(
      [...CORE, "load_mcp_server"].sort(),
    );
    const [bare] = await requestsOf({ toolPosture: "auto" });
    expect(namesOf(bare!)).toEqual(CORE);
    expect(bare!.systemPrompt ?? "").not.toContain("cortex tool");
  }, 15_000);

  it("activate-skill joins only when the workspace has a skill", async () => {
    expect(await turn0({ toolPosture: "auto" }, { skill: "sample" })).toEqual([...CORE, "activate-skill"].sort());
  }, 15_000);

  it("the system prompt is byte-identical before and after load_mcp_server, and in the rebuilt agent", async () => {
    const requests = await requestsOf({ toolPosture: "auto" }, {
      mcpServers: MCP_SERVERS,
      scenario: [{ toolCall: { name: "load_mcp_server", args: { server: "context7" } } }, { text: "FINAL ANSWER: done." }],
    });
    expect(requests.length).toBeGreaterThan(1);
    expect(JSON.stringify(requests[1]!.messages)).toContain("is now connected and ready");
    const rebuilt = await requestsOf({ toolPosture: "auto" }, { mcpServers: MCP_SERVERS, loaded: ["context7"] });
    const allLoaded = await requestsOf({ toolPosture: "auto" }, { mcpServers: MCP_SERVERS, loaded: MCP_SERVERS });
    expect(new Set([...requests, ...rebuilt, ...allLoaded].map((r) => r.systemPrompt))).toEqual(new Set([requests[0]!.systemPrompt]));
  }, 15_000);

  it("without recall, a tool result too large to show is read back with file-read", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-turn0-big-"));
    try {
      const lines = Array.from({ length: 6_000 }, (_, i) => `row-${i} ${"x".repeat(40)}`);
      fs.writeFileSync(path.join(workspace, "big.txt"), lines.join("\n"));
      const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
        const requests = await requestsOf(freshPayload(), {
          workspace, scenario: [{ toolCall: { name, args } }, { text: "FINAL ANSWER: done." }],
        });
        return requests[1]!.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      };
      const shown = await call("shell-execute", { command: "cat big.txt" });
      expect(shown).not.toContain("recall(");
      const saved = shown.split('file-read({"path":"')[1]?.split('"')[0];
      expect(saved, shown.slice(0, 600)).toBeDefined();
      expect(await call("file-read", { path: saved, offset: 3_000 })).toContain("row-3001 ");
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("what a session adds to the surface, and what it takes away", () => {
  it("tools picks http-get, crypto-price, spawn-agent and request_user_input; nothing else joins with them", async () => {
    const picked = ["http-get", "crypto-price", "spawn-agent", "request_user_input"];
    expect(await turn0({ toolPosture: "auto", tools: [...picked, "code-execute"] })).toEqual([...CORE, ...picked].sort());
  }, 15_000);

  it("Plan mode adds the checklist and questions; userInteraction adds questions alone", async () => {
    expect(await turn0({ toolPosture: "auto" }, { mode: "plan" })).toEqual([...CORE, "request_user_input", "todo"].sort());
    expect(await turn0({ toolPosture: "auto", rawConfig: { userInteraction: true } })).toEqual(
      [...CORE, "request_user_input"].sort(),
    );
  }, 15_000);

  it("explicit delegation and the orchestrator role add spawn-agent; an explicit off removes every sub-agent tool", async () => {
    expect(await turn0({ toolPosture: "auto", dynamicSubAgents: { enabled: true } })).toEqual([...CORE, "spawn-agent"].sort());
    expect(await turn0({ toolPosture: "auto", isBotHomeChat: true, botRole: "orchestrator" })).toEqual(
      expect.arrayContaining(["cortex", "spawn-agent", "activate-skill"]),
    );
    expect(await turn0({ toolPosture: "auto", dynamicSubAgents: { enabled: false } })).toEqual(
      CORE.filter((n) => !/^(spawn|manage)-agents$/.test(n)).sort(),
    );
  }, 15_000);

  it("Bot Home, Forge (agentControl), /skill cortex pin, and explicit tools:['cortex'] still attach cortex", async () => {
    const [botHome] = await requestsOf({ toolPosture: "auto", isBotHomeChat: true, botRole: "orchestrator" });
    expect(namesOf(botHome!)).toContain("cortex");
    expect(botHome!.systemPrompt ?? "").toContain(CORTEX_SYSTEM_LINE);

    const [forge] = await requestsOf({ toolPosture: "auto", agentControl: true });
    expect(namesOf(forge!)).toContain("cortex");
    expect(forge!.systemPrompt ?? "").toContain(CORTEX_SYSTEM_LINE);

    const [pinned] = await requestsOf({ toolPosture: "auto" }, { pins: ["cortex"] });
    expect(namesOf(pinned!)).toEqual(expect.arrayContaining(["cortex", "activate-skill"]));
    expect(pinned!.systemPrompt ?? "").toContain(CORTEX_SYSTEM_LINE);

    const [explicit] = await requestsOf({ toolPosture: "auto", tools: ["cortex"] });
    expect(namesOf(explicit!)).toContain("cortex");
    expect(explicit!.systemPrompt ?? "").toContain(CORTEX_SYSTEM_LINE);
  }, 15_000);

  it("child sub-agents spawned by a plain chat via spawn-agents do not inherit cortex", async () => {
    const requests = await requestsOf(freshPayload(), {
      scenario: [
        { toolCall: { name: "spawn-agents", args: { tasks: [{ name: "scout", task: "Reply done." }] } } },
        { text: "FINAL ANSWER: child done." },
        { text: "FINAL ANSWER: parent done." },
      ],
    });
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const req of requests) {
      expect(namesOf(req)).not.toContain("cortex");
      expect(req.systemPrompt ?? "").not.toContain(CORTEX_SYSTEM_LINE);
    }
  }, 15_000);

  it("an explicit focusedTools list still narrows what the model sees, and the Cortex line goes with its tool", async () => {
    const [request] = await requestsOf({
      toolPosture: "auto",
      agentControl: true,
      rawConfig: { tools: { focusedTools: ["file-read", "http-get"] } },
    });
    expect(namesOf(request!)).toEqual(expect.arrayContaining(["file-read", "http-get"]));
    expect(namesOf(request!)).not.toContain("cortex");
    expect(request!.systemPrompt ?? "").not.toContain(CORTEX_SYSTEM_LINE);
  }, 15_000);

  it("longHorizon adds the checklist", async () => {
    expect(await turn0({ toolPosture: "auto", horizonProfile: "long" }, { cortexOps: false })).toEqual([...CORE, "todo"].sort());
  }, 15_000);

  it("Read-only keeps every read tool, the read-only shell and the MCP loader, and no write or sub-agent tool", async () => {
    const readOnly = ["cortex", "crypto-price", "file-read", "grep", "http-get", "list-directory", "load_mcp_server", "shell-execute", "web-search"];
    const names = await turn0(
      { toolPosture: "read-only", dynamicSubAgents: { enabled: true }, tools: ["spawn-agent"], rawConfig: { userInteraction: false } },
      { mcpServers: MCP_SERVERS },
    );
    expect(names).toEqual(readOnly);
  }, 15_000);
});
