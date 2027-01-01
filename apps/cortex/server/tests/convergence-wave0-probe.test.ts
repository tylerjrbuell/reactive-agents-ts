// Run: bun run repo test apps/cortex/server/tests/convergence-wave0-probe.test.ts
// Artifact: WAVE0_PROBE_OUT=<path> bun test apps/cortex/server/tests/convergence-wave0-probe.test.ts --timeout 60000
/**
 * Convergence Wave 0 probe (slice 0.1): zero-token measurement of what four Cortex chat arms
 * put on the model wire across three kernel iterations.
 *
 * Decision rule (fixed before measuring): this probe RECORDS, it does not judge. It never asserts
 * that the system prefix or tool list is stable; churn is a legitimate finding. It asserts only
 * structure (three iterations per arm, non-empty tool names where the arm exposes tools).
 *
 * Capture seam: no production code. Each arm's `BuildCortexAgentParams` comes from the same
 * `buildChatAgentParams` path a real chat turn uses, goes through `cortexAgentBuilder`, and the
 * builder's LLM is replaced (`withReplayLLM`) by a recording wrapper over the deterministic test
 * provider. The wrapper sees the exact `CompletionRequest` the kernel sends: `systemPrompt`,
 * `messages`, `tools`.
 *
 * Per-iteration definitions (an iteration is one kernel think call, purpose `think`):
 *  - systemPrefix:  `request.systemPrompt` as sent (the cacheable prefix).
 *  - volatileTail:  the messages after the last assistant message (the trailing user and
 *                   tool-result turns the kernel appends fresh each iteration), as JSON.
 *  - toolSchema:    `JSON.stringify(request.tools)` (wire tool list, order preserved).
 *  - hashes:        sha256 hex, first 12 chars. `toolsHash` is over canonical JSON (object keys
 *                   sorted, array order kept: a reorder is genuine cache churn).
 *  - token fields:  `Math.ceil(chars / 4)`, an ESTIMATE, not a tokenizer count.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { Layer } from "effect";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import {
  LLMService,
  TestLLMService,
  type CompletionRequest,
  type TestTurn,
} from "@reactive-agents/llm-provider";
import { applySchema } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { cortexAgentBuilder, type BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import type { SessionControlPort } from "../services/chat-proposal-service.js";

type ArmName =
  | "cortex-auto"
  | "cortex-read-only"
  | "cortex-orchestrator-home"
  | "cortex-agent-control";

interface IterationRecord {
  readonly iter: number;
  readonly visibleToolNames: readonly string[];
  readonly toolSchemaChars: number;
  readonly systemPrefixChars: number;
  readonly volatileTailChars: number;
  readonly toolSchemaTokensEst: number;
  readonly systemPrefixTokensEst: number;
  readonly volatileTailTokensEst: number;
  readonly systemHash: string;
  readonly toolsHash: string;
}

interface ArmRecord {
  readonly arm: ArmName;
  readonly configNote: string;
  readonly iterations: readonly IterationRecord[];
  readonly prefixStable: boolean;
  readonly toolsStable: boolean;
}

const ITERATIONS = 3;
const sha12 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);
const est = (chars: number): number => Math.ceil(chars / 4);

/** Canonical JSON: object keys sorted recursively, array order preserved. */
const canonical = (v: unknown): string => {
  const norm = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(norm)
      : x !== null && typeof x === "object"
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, val]) => [k, norm(val)]),
          )
        : x;
  return JSON.stringify(norm(v));
};

/** Two scripted harmless tool calls, then the final answer: three kernel iterations. */
const SCENARIO: TestTurn[] = [
  { toolCall: { name: "file-read", args: { path: "./wave0-probe-missing-a.txt" } } },
  { toolCall: { name: "file-read", args: { path: "./wave0-probe-missing-b.txt" } } },
  { text: "FINAL ANSWER: probe done." },
];

function recordingLayer(sink: CompletionRequest[]) {
  const inner = TestLLMService([...SCENARIO]);
  return Layer.succeed(LLMService, {
    ...inner,
    complete: (request: CompletionRequest) => {
      if (request.purpose === undefined || request.purpose === "think") sink.push(request);
      return inner.complete(request);
    },
    stream: (request: CompletionRequest) => {
      if (request.purpose === undefined || request.purpose === "think") sink.push(request);
      return inner.stream(request);
    },
  } as typeof LLMService.Service);
}

function iterationOf(iter: number, req: CompletionRequest): IterationRecord {
  const tools = req.tools ?? [];
  const toolSchemaJson = JSON.stringify(tools);
  const system = req.systemPrompt ?? "";
  const messages = req.messages;
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const tail = JSON.stringify(messages.slice(lastAssistant + 1));
  return {
    iter,
    visibleToolNames: tools.map((t) => t.name),
    toolSchemaChars: toolSchemaJson.length,
    systemPrefixChars: system.length,
    volatileTailChars: tail.length,
    toolSchemaTokensEst: est(toolSchemaJson.length),
    systemPrefixTokensEst: est(system.length),
    volatileTailTokensEst: est(tail.length),
    systemHash: sha12(system),
    toolsHash: sha12(canonical(tools)),
  };
}

const fakeGateway = (): AutonomicsGateway => ({
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
});

const stubSessionControl: SessionControlPort = {
  propose: async () => ({ ok: false, error: "probe stub" }) as never,
  status: () => "probe",
  describe: () => "probe",
  listSchedules: () => "probe",
};

describe("convergence wave 0 probe: Cortex arms on the wire (zero token)", () => {
  let db: Database;
  let svc: ChatSessionService;
  let ws: string;
  const records: ArmRecord[] = [];

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    svc = new ChatSessionService(db);
    ws = mkdtempSync(join(tmpdir(), "cortex-wave0-ws-"));
  });

  afterEach(async () => {
    await svc.disposeAll();
    db.close();
    rmSync(ws, { recursive: true, force: true });
  });

  const paramsOf = (sessionId: string): BuildCortexAgentParams => {
    const row = getChatSession(db, sessionId)!;
    return (
      svc as unknown as {
        buildChatAgentParams: (
          id: string,
          cfg: Record<string, unknown>,
          stable: string | undefined,
        ) => BuildCortexAgentParams;
      }
    ).buildChatAgentParams(sessionId, row.agentConfig, row.stableAgentId);
  };

  async function measure(arm: ArmName, configNote: string, params: BuildCortexAgentParams): Promise<void> {
    const sink: CompletionRequest[] = [];
    const builder = await cortexAgentBuilder({ ...params, testScenario: SCENARIO });
    const agent = await builder.withReplayLLM(recordingLayer(sink)).build();
    try {
      await agent.run("Probe: read ./wave0-probe-missing-a.txt then ./wave0-probe-missing-b.txt, then answer.");
    } finally {
      await agent.dispose();
    }
    const iterations = sink.slice(0, ITERATIONS).map((r, i) => iterationOf(i, r));
    const same = (f: (r: IterationRecord) => string) => new Set(iterations.map(f)).size === 1;
    records.push({
      arm,
      configNote,
      iterations,
      prefixStable: same((r) => r.systemHash),
      toolsStable: same((r) => r.toolsHash),
    });
    expect(sink.length).toBeGreaterThanOrEqual(ITERATIONS);
    expect(iterations).toHaveLength(ITERATIONS);
    expect(iterations[0]!.visibleToolNames.length).toBeGreaterThan(0);
  }

  const baseCfg = () => ({ provider: "test", model: "test-model", enableTools: true, workspace: ws });

  it("cortex-auto: non-orchestrator chat, toolPosture auto", async () => {
    const cfg = { ...baseCfg(), toolPosture: "auto" };
    const sid = await svc.createSession({ agentConfig: cfg });
    await measure("cortex-auto", `buildChatAgentParams session agentConfig=${JSON.stringify(cfg)}`, paramsOf(sid));
    // Wave 8c pin (zero tokens): short-horizon auto pins the 4-tool upfront coding core
    // (`shell-execute`, `file-read`, `file-write`, `list-directory`) + `discover-tools` + `recall`
    // (6 tools with 0 skills and 0 lazy MCP servers), keeping Turn 0 <= 10 (standard) and <= 11
    // (with sub-agents) even when skills + lazy MCP servers are registered. Secondary built-ins
    // (`file-edit`, `grep`, `web-search`, `crypto-price`, `http-get`) stay discoverable via `discover-tools`.
    const names = records.at(-1)!.iterations[0]!.visibleToolNames;
    expect(names).toEqual(expect.arrayContaining(["shell-execute", "file-read", "file-write", "list-directory", "discover-tools", "recall"]));
    for (const dropped of [
      "file-edit",
      "grep",
      "web-search",
      "activate-skill",
      "load_mcp_server",
      "crypto-price",
      "code-execute",
      "http-get",
      "brief",
      "find",
      "todo",
      "manage-processes",
      "spawn-agent",
      "spawn-agents",
      "manage-agents",
      "request_user_input",
    ]) {
      expect(names).not.toContain(dropped);
    }
    // 4 upfront core tools + `discover-tools` + `recall` = 6 tools on clean short-horizon Turn 0 (<= 10).
    expect(names.length).toBeLessThanOrEqual(10);
    expect(names).toHaveLength(6);
  });

  it("cortex-read-only: toolPosture read-only", async () => {
    const cfg = { ...baseCfg(), toolPosture: "read-only" };
    const sid = await svc.createSession({ agentConfig: cfg });
    await measure("cortex-read-only", `buildChatAgentParams session agentConfig=${JSON.stringify(cfg)}`, paramsOf(sid));
    // Wave 3.4 + Wave 8d pin: Read-only sees the read-only shell, minimal read core, and no write tool.
    const names = records.at(-1)!.iterations[0]!.visibleToolNames;
    expect(names).toEqual(expect.arrayContaining(["shell-execute", "file-read", "grep", "list-directory", "discover-tools", "recall"]));
    for (const write of ["file-write", "file-edit", "code-execute"]) expect(names).not.toContain(write);
    for (const deferred of ["web-search", "http-get", "crypto-price", "activate-skill", "load_mcp_server", "brief", "find"]) {
      expect(names).not.toContain(deferred);
    }
    // 4 upfront read-only core tools + `discover-tools` + `recall` = 6 tools on clean short-horizon Turn 0 (<= 10).
    expect(names.length).toBeLessThanOrEqual(10);
    expect(names).toHaveLength(6);
  });

  it("cortex-orchestrator-home: Orchestrator Autonomic Home Chat, posture auto", async () => {
    const opFixture = makeTestCortexOpDeps({ db, gateway: fakeGateway(), inboxOpts: { db, env: {} } });
    svc.attachCortexOps(opFixture.deps);
    const created = await createAutonomic(db, fakeGateway(), {
      id: "wave0-orchestrator",
      name: "Wave0 Orchestrator",
      provider: "test",
      model: "test-model",
      role: "orchestrator",
      toolPosture: "auto",
    });
    expect(created.ok).toBe(true);
    const ensured = ensureBotHomeSession(db, "wave0-orchestrator");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    await svc.updateSessionConfig(ensured.homeSessionId, { workspace: ws });
    await measure(
      "cortex-orchestrator-home",
      `createAutonomic role=orchestrator toolPosture=auto provider=test; ensureBotHomeSession; workspace=tmp; attachAutonomicsControl(fake gateway); sessionConfig=${JSON.stringify(getChatSession(db, ensured.homeSessionId)!.agentConfig)}`,
      paramsOf(ensured.homeSessionId),
    );
  });

  it("cortex-agent-control: auto posture + agentControl true (session-control tool)", async () => {
    svc.attachSessionControl(stubSessionControl);
    const cfg = { ...baseCfg(), toolPosture: "auto", agentControl: true };
    const sid = await svc.createSession({ agentConfig: cfg });
    await measure(
      "cortex-agent-control",
      `buildChatAgentParams session agentConfig=${JSON.stringify(cfg)}; attachSessionControl(stub port)`,
      paramsOf(sid),
    );
  });

  it("writes the arm records when WAVE0_PROBE_OUT is set", () => {
    const out = process.env.WAVE0_PROBE_OUT;
    if (!out) return;
    // Arms run in order within this file; the artifact needs all four.
    expect(records.map((r) => r.arm)).toEqual([
      "cortex-auto",
      "cortex-read-only",
      "cortex-orchestrator-home",
      "cortex-agent-control",
    ]);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(records, null, 2)}\n`);
  });
});
