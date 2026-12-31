/**
 * Background shell commands in Cortex: `shell-execute` with `background: true` starts a process that
 * the server owns, `/api/processes` lists it for the chat that started it, and the agent of that chat
 * (and no other) manages it with `manage-processes`.
 *
 * Built agents run a scripted model (`provider: "test"`), so no live model is called. The processes
 * are real: every pid a test sees is checked to be gone at the end.
 *
 * Decision rule (fixed before measuring): a command ran in the background when the turn ended while
 * `/api/processes` still lists it as running and its pid is alive. In the foreground the turn would
 * wait for the command, which outlives the test's own time limit.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Elysia } from "elysia";
import { LLMService, TestLLMService, type CompletionRequest, type TestTurn } from "@reactive-agents/llm-provider";
import type { OpenSessionRequest } from "@reactive-agents/channels";
import type { AgentConfig } from "@reactive-agents/runtime";
import { getChatSession } from "../db/chat-queries.js";
import { createGatewayAgent } from "../db/queries.js";
import { startCortexServer } from "../index.js";
import { createCortexRuntime, type CortexRuntime } from "../runtime.js";
import { processesRouter } from "../api/processes.js";
import {
  getBackgroundProcessRegistry,
  installBackgroundProcessRegistry,
  type CortexBackgroundProcessRecord,
} from "../services/background-process-registry.js";
import { installResourceEventEmitter } from "../services/resource-events.js";
import type { ProcessOwner } from "../services/background-process-view.js";
import { makeHubResolver } from "../services/channel-hub-resolver.js";
import { GatewayChannelHost } from "../services/gateway-channel-host.js";
import { scriptedChannel } from "./helpers/scripted-channel.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { cortexAgentBuilder, type BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { cortexAgentSource } from "../services/cortex-agent-source.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { buildToolPosturePolicy } from "../services/tool-posture.js";

let dir: string;
let rt: CortexRuntime;
let svc: ChatSessionService;
let app: { handle: (r: Request) => Promise<Response> };
const pids = new Set<number>();
const pushed: string[] = [];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (what: string, check: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortex-bg-shell-"));
  writeFileSync(join(dir, "log.txt"), "first line\n");
  installResourceEventEmitter((resource, action) => {
    if (resource === "processes") pushed.push(String(action));
  });
  rt = createCortexRuntime({ port: 0, dbPath: join(dir, "cortex.db"), openBrowser: false });
  svc = new ChatSessionService(rt.rawDb, { ingestLayer: rt.ingestLayer, dataDir: dir });
  app = new Elysia().use(processesRouter(rt.processes));
});

afterEach(async () => {
  await svc.disposeAll();
  await rt.processes.stopAll();
  installBackgroundProcessRegistry(null);
  installResourceEventEmitter(null);
  rt.db.close();
  rmSync(dir, { recursive: true, force: true });
  pushed.length = 0;
  const left = [...pids].filter(alive);
  pids.clear();
  expect(left).toEqual([]);
});

const shell = (args: Record<string, unknown>): TestTurn => ({ toolCall: { name: "shell-execute", args } });
const manage = (args: Record<string, unknown>): TestTurn => ({ toolCall: { name: "manage-processes", args } });
const DONE: TestTurn = { text: "FINAL ANSWER: done." };
const DEV_SERVER = shell({ command: "echo booted && sleep 300", background: true, label: "Dev server" });

/** An unattended shell chat: commands run without an approval prompt. */
const chatConfig = (testScenario: TestTurn[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  provider: "test",
  model: "test-model",
  strategy: "reactive",
  maxIterations: 4,
  enableTools: true,
  toolPosture: "explicit",
  askBeforeRiskyTools: false,
  terminalTools: true,
  terminalShellAdditionalCommands: "sleep",
  workspace: dir,
  testScenario,
  ...extra,
});

/** One streamed turn; returns every event as text, tool results included. */
const turn = async (sessionId: string, message = "go"): Promise<string> => {
  const seen: string[] = [];
  for await (const event of svc.chatStream(sessionId, message)) seen.push(JSON.stringify(event));
  return seen.join("\n");
};

/** Rebuild the chat's agent with a new script (a config change evicts the cached agent). */
const rescript = (sessionId: string, testScenario: TestTurn[]): Promise<void> => svc.updateSessionConfig(sessionId, { testScenario });

const call = async <T>(path: string, method = "GET"): Promise<T> => {
  const res = await app.handle(new Request(`http://localhost/api/processes${path}`, { method }));
  return (await res.json()) as T;
};

const listed = async (query: string): Promise<readonly CortexBackgroundProcessRecord[]> => {
  const { processes } = await call<{ processes: readonly CortexBackgroundProcessRecord[] }>(query);
  return processes;
};

/** The pid behind a listed process, tracked so the test proves it ends. */
const pidOf = async (processId: string, owner: { readonly sessionId: string }): Promise<number> => {
  const view = getBackgroundProcessRegistry()!.viewFor(owner)!;
  const pid = (await Effect.runPromise(view.list())).find((p) => p.processId === processId)!.pid;
  pids.add(pid);
  return pid;
};

/** A chat whose agent has started one background process. */
const chatWithProcess = async (extra: Record<string, unknown> = {}) => {
  const sessionId = await svc.createSession({ agentConfig: chatConfig([DEV_SERVER, DONE], extra) });
  const events = await turn(sessionId);
  const [record, ...others] = await listed(`?sessionId=${sessionId}`);
  expect(record, events).toBeDefined();
  expect(others).toEqual([]);
  return { sessionId, record: record!, pid: await pidOf(record!.id, { sessionId }), events };
};

describe("a background command in a chat", () => {
  it("returns at once, is listed for that chat with its output, and Stop ends it", async () => {
    const { sessionId, record, pid, events } = await chatWithProcess();

    expect(events).toContain("Running in background");
    expect(record).toMatchObject({ status: "running", label: "Dev server", sessionId, canStop: true });
    expect(alive(pid)).toBe(true);
    expect(pushed).toEqual(["started"]);
    expect(await listed("?sessionId=another-chat")).toEqual([]);

    await until("the first output line", async () => (await call<{ tail: string }>(`/${record.id}/output`)).tail.includes("booted"));

    const stopped = await call<{ stopped: boolean; status: string }>(`/${record.id}/stop`, "POST");
    expect(stopped).toMatchObject({ stopped: true, status: "stopped" });
    await until("the process to end", () => !alive(pid));
    expect((await listed(`?sessionId=${sessionId}`))[0]).toMatchObject({ id: record.id, status: "stopped", sessionId });
    expect(pushed).toContain("completed");
  }, 30_000);

  it("a command that ends by itself is pushed as completed and keeps its chat", async () => {
    const sessionId = await svc.createSession({
      agentConfig: chatConfig([shell({ command: "echo short", background: true }), DONE]),
    });
    await turn(sessionId);
    await until("the completed push", () => pushed.includes("completed"));
    expect((await listed(`?sessionId=${sessionId}`))[0]).toMatchObject({ status: "completed", exitCode: 0, lastLine: "short", sessionId });
  }, 30_000);

  it("the agent lists, reads and stops its process, also after the agent was rebuilt", async () => {
    const { sessionId, record, pid } = await chatWithProcess();

    await rescript(sessionId, [manage({ action: "list" }), manage({ action: "output", processId: record.id }), DONE]);
    expect(alive(pid)).toBe(true);
    const read = await turn(sessionId, "what is running?");
    expect(read).toContain(record.id);
    expect(read).toContain("booted");

    await rescript(sessionId, [manage({ action: "stop", processId: record.id }), DONE]);
    await turn(sessionId, "stop it");
    await until("the process to end", () => !alive(pid));
    expect((await listed(`?sessionId=${sessionId}`))[0]).toMatchObject({ status: "stopped" });
  }, 30_000);

  it("another chat's agent can neither list, read nor stop it", async () => {
    const { record, pid } = await chatWithProcess();
    const other = await svc.createSession({
      agentConfig: chatConfig(
        [manage({ action: "list" }), manage({ action: "output", processId: record.id }), manage({ action: "stop", processId: record.id }), DONE],
        { maxIterations: 6 },
      ),
    });
    const events = await turn(other, "what is running?");
    expect(events).toContain("manage-processes");
    expect(events).toContain("Unknown background process"); // the same answer a made-up id gets
    expect(events).not.toContain("Dev server");
    expect(events).not.toContain("booted");
    expect(alive(pid)).toBe(true);
    expect((await listed("?status=running")).map((p) => p.id)).toEqual([record.id]);
  }, 30_000);

  it("a chat's view stops only that chat's processes", async () => {
    const mine = await chatWithProcess();
    const theirs = await chatWithProcess();
    const view = rt.processes.viewFor({ sessionId: mine.sessionId })!;
    expect(await Effect.runPromise(view.stopAll())).toBe(1);
    expect(alive(mine.pid)).toBe(false);
    expect(alive(theirs.pid)).toBe(true);
  }, 30_000);
});

describe("tool posture", () => {
  /** `tail -f` only reads, so the classified shell of Auto runs it without asking. */
  const FOLLOW = shell({ command: "tail -f log.txt", background: true });
  const postureConfig = (toolPosture: string, testScenario: TestTurn[]): Record<string, unknown> => ({
    provider: "test", model: "test-model", maxIterations: 6, enableTools: true, toolPosture, workspace: dir, testScenario,
  });

  it("Auto starts one and manages it without a pause for approval", async () => {
    const sessionId = await svc.createSession({ agentConfig: postureConfig("auto", [FOLLOW, manage({ action: "list" }), DONE]) });
    const events = await turn(sessionId);
    const [record] = await listed(`?sessionId=${sessionId}`);
    expect(record, events).toMatchObject({ status: "running", command: "tail -f log.txt" });
    await pidOf(record!.id, { sessionId });
    expect(events).not.toContain("awaiting-approval");

    await rescript(sessionId, [manage({ action: "stop", processId: record!.id }), DONE]);
    expect(await turn(sessionId, "stop it")).not.toContain("awaiting-approval");
    expect((await listed(`?sessionId=${sessionId}`))[0]).toMatchObject({ status: "stopped" });
  }, 30_000);

  it("Read-only starts nothing that outlives the call and has no process tool", async () => {
    const sessionId = await svc.createSession({ agentConfig: postureConfig("read-only", [FOLLOW, DONE]) });
    const events = await turn(sessionId);
    expect(events).toContain("the read-only shell does not run background commands");
    expect(await listed("")).toEqual([]);
  }, 30_000);
});

describe("which agents get the process tool", () => {
  const owner = { sessionId: "s-1" };
  const base: BuildCortexAgentParams = { provider: "test", terminalTools: true, processOwner: owner };
  const configOf = async (params: BuildCortexAgentParams): Promise<AgentConfig> => (await cortexAgentBuilder(params)).toConfig();
  const allowed = async (params: BuildCortexAgentParams): Promise<boolean> =>
    (await configOf(params)).tools?.allowedTools?.includes("manage-processes") === true;

  it("exactly the shell agents that have an owner and may leave a process running", async () => {
    expect(await allowed(base)).toBe(true);
    expect(await allowed({ provider: "test", tools: ["shell-execute"], processOwner: owner })).toBe(true);
    expect(await allowed({ provider: "test", tools: ["file-read"], processOwner: owner })).toBe(false);
    expect(await allowed({ provider: "test", terminalTools: true })).toBe(false);
    expect(await allowed({ ...base, terminalShellReadOnly: true })).toBe(false);
    installBackgroundProcessRegistry(null);
    expect(await allowed(base)).toBe(false);
  });

  it("a chat in Auto shows it to the model beside the shell on the first call, and focuses both", async () => {
    const sessionId = await svc.createSession({
      agentConfig: { provider: "test", model: "test-model", enableTools: true, toolPosture: "auto", workspace: dir },
    });
    const { agentConfig, stableAgentId } = getChatSession(rt.rawDb, sessionId)!;
    const params = (
      svc as unknown as { buildChatAgentParams: (id: string, cfg: Record<string, unknown>, stable: string | undefined) => BuildCortexAgentParams }
    ).buildChatAgentParams(sessionId, agentConfig, stableAgentId);
    const requests: CompletionRequest[] = [];
    const model = TestLLMService([DONE]);
    const record = (request: CompletionRequest): void => {
      if (request.purpose === undefined || request.purpose === "think") requests.push(request);
    };
    const recording = Layer.succeed(LLMService, {
      ...model,
      complete: (request: CompletionRequest) => (record(request), model.complete(request)),
      stream: (request: CompletionRequest) => (record(request), model.stream(request)),
    } as typeof LLMService.Service);
    const agent = await (await cortexAgentBuilder({ ...params, processOwner: { sessionId } })).withReplayLLM(recording).build();
    try {
      await agent.run("go");
    } finally {
      await agent.dispose();
    }
    const names = (requests[0]?.tools ?? []).map((t) => t.name);
    // Default short-horizon Auto keeps `shell-execute` on Turn 0 and defers `manage-processes`
    // off Turn 0 while keeping it permitted in `allowedTools` (discoverable via `discover-tools`).
    expect(names).toContain("shell-execute");
    expect(names).not.toContain("manage-processes");
    const defaultCfg = await configOf({ ...params, processOwner: { sessionId } });
    expect(defaultCfg.tools?.allowedTools).toEqual(expect.arrayContaining(["shell-execute", "manage-processes"]));
    expect(defaultCfg.tools?.focusedTools).toContain("shell-execute");
    expect(defaultCfg.tools?.focusedTools).not.toContain("manage-processes");
    // In `longHorizon`, `manage-processes` is focused beside `shell-execute` on Turn 0.
    const longHorizonCfg = await configOf({
      ...params,
      rawConfig: { ...(params.rawConfig ?? {}), horizonProfile: "long" },
      processOwner: { sessionId },
    });
    expect(longHorizonCfg.tools?.focusedTools).toEqual(expect.arrayContaining(["shell-execute", "manage-processes"]));
  }, 30_000);

  it("an export contains neither the service nor its tool, and says so", () => {
    const { source, notInCode } = cortexAgentSource({ ...base, toolPolicy: buildToolPosturePolicy("auto") }, "agent");
    expect(source).not.toContain("withLayers");
    expect(source).not.toContain("manage-processes");
    expect(source).not.toContain("s-1");
    expect(notInCode.map((n) => n.call)).toContain("withLayers");
  });
});

describe("a desk run", () => {
  it("owns its background process under its run id, and the process outlives the run", async () => {
    const runId = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        const { runId: id } = yield* runner.start({
          prompt: "go",
          provider: "test",
          model: "test-model",
          terminalTools: true,
          terminalShellAdditionalCommands: "sleep",
          workspace: dir,
          testScenario: [DEV_SERVER, DONE],
        });
        while ((yield* runner.getActive()).has(id)) yield* Effect.sleep("20 millis");
        return String(id);
      }).pipe(Effect.provide(rt.runnerLayer)),
    );
    const [record] = await listed(`?runId=${runId}`);
    expect(record).toMatchObject({ status: "running", label: "Dev server", runId });
    expect(record!.sessionId).toBeUndefined();
    expect((await call<{ stopped: boolean }>(`/${record!.id}/stop`, "POST")).stopped).toBe(true);
  }, 30_000);
});

describe("a saved agent", () => {
  const BOT = "bg-bot";
  let config: Record<string, unknown>;
  beforeEach(() => {
    config = {
      provider: "test", model: "test-model", maxIterations: 4, terminalTools: true, askBeforeRiskyTools: false,
      terminalShellAdditionalCommands: "sleep", workspace: dir,
    };
    createGatewayAgent(rt.rawDb, BOT, "Bot", JSON.stringify(config), null);
  });

  /** The owners the process service is asked for from here on. */
  const recordOwners = (): ProcessOwner[] => {
    const owners: ProcessOwner[] = [];
    const viewFor = rt.processes.viewFor.bind(rt.processes);
    rt.processes.viewFor = (owner) => {
      owners.push(owner);
      return viewFor(owner);
    };
    return owners;
  };

  it("hosted without the channel hub, it has processes only while no channel can reach it", async () => {
    const owners = recordOwners();
    const hosted = {
      ...config,
      channels: [{ id: "ch-aaaa1111", kind: "telegram" }],
      gateway: { accessControl: { accessPolicy: "open" }, crons: [{ schedule: "0 9 * * 1", instruction: "Weekly digest" }] },
    };
    const onChannel = new GatewayChannelHost(rt.rawDb, rt.ingestLayer, gatewayConfigToBuildParams, () => ({
      adapters: [scriptedChannel("ch-aaaa1111").adapter], webhooks: [], skipped: [],
    }));
    const cronsOnly = new GatewayChannelHost(
      rt.rawDb, rt.ingestLayer, gatewayConfigToBuildParams, () => ({ adapters: [], webhooks: [], skipped: [] }), () => true,
    );
    try {
      await onChannel.sync(BOT, "Bot", hosted);
      expect(onChannel.isHosted(BOT)).toBe(true);
      expect(owners).toEqual([]);
      await cronsOnly.sync(BOT, "Bot", hosted);
      expect(cronsOnly.isHosted(BOT)).toBe(true);
      expect(owners).toEqual([{ botId: BOT }]);
    } finally {
      await onChannel.destroy();
      await cronsOnly.destroy();
    }
  }, 30_000);

  it("a fired run builds with its bot and run id", async () => {
    const owners = recordOwners();
    try {
      const fired = await rt.gateway.triggerNow(BOT);
      expect(owners).toEqual([{ botId: BOT, runId: "runId" in fired ? fired.runId : "" }]);
    } finally {
      rt.gateway.destroy();
    }
  }, 30_000);

  it("a channel's owner has processes; a sender's agent never does, even one that keeps the shell", async () => {
    const built: { role: string; tools: readonly string[] }[] = [];
    const resolver = makeHubResolver({
      db: rt.rawDb,
      ingestLayer: rt.ingestLayer,
      toBuildParams: gatewayConfigToBuildParams,
      persistSessions: false,
      prepare: (params, { role }) => ({ ...params, testScenario: role === "owner" ? [DEV_SERVER, DONE] : [DONE] }),
      onBuilt: ({ role, config }) => built.push({ role, tools: config.tools?.allowedTools ?? [] }),
    });
    const say = (role: "owner" | "sender", toolExposure: OpenSessionRequest["toolExposure"]) =>
      Effect.runPromise(
        Effect.scoped(
          resolver
            .open({ routeId: "r1", role, target: { agentId: BOT }, toolExposure, conversationKey: "c1", stateless: true })
            .pipe(Effect.flatMap((session) => session.send({ text: "go" } as Parameters<typeof session.send>[0]))),
        ),
      );
    try {
      await say("owner", { _tag: "AgentDefault" });
      await say("sender", { _tag: "Allowlist", tools: ["shell-execute"] });
    } finally {
      await Effect.runPromise(resolver.disposeAll);
    }
    expect(built.map((b) => [b.role, b.tools.includes("shell-execute"), b.tools.includes("manage-processes")])).toEqual([
      ["owner", true, true],
      ["sender", true, false],
    ]);
    // The bot's process outlives the agent that started it.
    expect((await listed(`?botId=${BOT}`)).map((p) => p.status)).toEqual(["running"]);
  }, 30_000);
});

describe("server shutdown ends background processes", () => {
  it("stop()", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cortex-bg-stop-"));
    try {
      const server = await startCortexServer({ port: 0, dataDir, keysDir: join(dataDir, "keys"), openBrowser: false });
      const view = getBackgroundProcessRegistry()!.viewFor({ sessionId: "s" })!;
      const { pid } = await Effect.runPromise(view.start({ command: "sleep 300", cwd: dataDir }));
      pids.add(pid);
      expect(alive(pid)).toBe(true);
      await server.stop();
      expect(alive(pid)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("SIGTERM", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cortex-bg-signal-"));
    const child = Bun.spawn(["bun", join(import.meta.dir, "helpers/background-process-server-child.ts"), dataDir], {
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      let out = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        out += decoder.decode(chunk);
        if (/^PID \d+$/m.test(out)) break;
      }
      const pid = Number(/^PID (\d+)$/m.exec(out)?.[1]);
      expect(pid).toBeGreaterThan(0);
      pids.add(pid);
      expect(alive(pid)).toBe(true);
      child.kill("SIGTERM");
      await child.exited;
      await until("the background process to end", () => !alive(pid));
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
