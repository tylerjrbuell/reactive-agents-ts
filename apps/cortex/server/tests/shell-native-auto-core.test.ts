// Run: bun run repo test apps/cortex/server/tests/shell-native-auto-core.test.ts
/**
 * Convergence Wave 3.4: the classified shell and workspace writes in Auto, the read-only shell in
 * Read-only, the run token the shell receives, and the Settings verify command. Built agents run a
 * scripted model (`provider: "test"`), so no live model is called.
 *
 * Decision rule (fixed before measuring): a call "ran" when its side effect is on disk (a created
 * file) or its output is in the observations; it was "held" when the side effect is absent and the
 * run either paused for approval or the observation says the call was refused. Surface counts are
 * the tools the model sees at iteration 0 (the first `think` request's `tools`).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { classifyShellCommand } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { getChatSession } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { cortexAgentBuilder, shellTerminalOption, type BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { chatPostureParams } from "../services/chat-tool-params.js";
import { createRunTokenService } from "../services/run-tokens.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { spawnBotWorker } from "../services/bot-workers.js";
import { shellOverlayOption } from "../services/cortex-shell-overlay.js";
import { openShellLease, shellLeaseForBuild } from "../services/run-shell-lease.js";
import { patchPreferences } from "../services/preferences.js";
import { withSettingsVerifyCommand } from "../services/verify-command.js";
import { SETTINGS_OPS } from "../ops/settings-ops.js";
import { LEAN_CORE_BUILTINS, promptHasHttpFetchIntent } from "../services/posture-tool-surface.js";

const idleGateway: AutonomicsGateway = {
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
};

let db: Database;
let svc: ChatSessionService;
let ws: string;

beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
  ws = mkdtempSync(join(tmpdir(), "cortex-w34-ws-"));
  writeFileSync(join(ws, "a.txt"), "hello");
});
afterEach(async () => {
  await svc.disposeAll();
  db.close();
  rmSync(ws, { recursive: true, force: true });
});

const baseCfg = (posture: string) => ({ provider: "test", model: "test-model", enableTools: true, workspace: ws, toolPosture: posture });

const paramsOf = (sessionId: string): BuildCortexAgentParams => {
  const row = getChatSession(db, sessionId)!;
  return (
    svc as unknown as {
      buildChatAgentParams: (id: string, cfg: Record<string, unknown>, stable: string | undefined) => BuildCortexAgentParams;
    }
  ).buildChatAgentParams(sessionId, row.agentConfig, row.stableAgentId);
};

/** Run a scripted turn on the agent the chat path would build for `posture`. */
async function runScript(posture: string, scenario: TestTurn[], extra: Partial<BuildCortexAgentParams> = {}) {
  const sid = await svc.createSession({ agentConfig: baseCfg(posture) });
  const builder = await cortexAgentBuilder({ ...paramsOf(sid), ...extra, testScenario: scenario });
  const agent = await builder.build();
  try {
    return await agent.run("go");
  } finally {
    await agent.dispose();
  }
}

const observationsOf = (r: Awaited<ReturnType<typeof runScript>>): string =>
  (r.metadata.reasoningSteps ?? [])
    .filter((s: { type: string }) => s.type === "observation")
    .map((s: { content: string }) => s.content)
    .join("\n");

describe("posture tool surface", () => {
  const surfaceOf = (cfg: Record<string, unknown>) => chatPostureParams({ provider: "test", ...cfg }, db);

  it("Auto and Answer-for-me pin the lean coding core on iteration 0 and keep crypto-price and http-get lazy-discoverable", () => {
    for (const toolPosture of ["auto", "answer-for-me"]) {
      const p = surfaceOf({ toolPosture });
      expect(p.mergedTools).toEqual(
        expect.arrayContaining([
          "shell-execute",
          "file-read",
          "file-edit",
          "file-write",
          "grep",
          "list-directory",
          "web-search",
          "crypto-price",
          "http-get",
        ]),
      );
      expect(p.mergedTools).not.toContain("code-execute");
      expect(p.disclosure).toBe("discover"); // short-horizon auto uses discover + focusedTools so Turn 0 stays <= 10 tools
      expect(p.focusedTools).toEqual(
        expect.arrayContaining(["shell-execute", "file-read", "file-write", "list-directory"]),
      );
      for (const deferred of ["file-edit", "grep", "web-search", "crypto-price", "http-get", "code-execute"]) {
        expect(p.focusedTools).not.toContain(deferred);
      }
      // Long-horizon still pins the full lean coding core in focusedTools.
      const longP = surfaceOf({ toolPosture, horizonProfile: "long" });
      expect(longP.focusedTools).toEqual(
        expect.arrayContaining(["shell-execute", "file-read", "file-edit", "file-write", "grep", "list-directory", "web-search"]),
      );
      expect(p.shellReadOnly).toBeUndefined();
      // The approval gate is on: the ToolPolicyGate's explicit `allow` lifts the static
      // `requiresApproval` of workspace writes, and `destructive`/`unknown` calls pause for a person.
      expect(p.approvalPolicy).toEqual({ mode: "detach" });
    }
  });

  it("Auto and Answer-for-me build the shell with allowlistMode classifier; the other postures stay strict", async () => {
    const mode = async (toolPosture: string) => {
      const sid = await svc.createSession({ agentConfig: baseCfg(toolPosture) });
      const p = paramsOf(sid);
      const terminal = shellTerminalOption(p);
      return terminal === true ? undefined : terminal.allowlistMode;
    };
    expect(await mode("auto")).toBe("classifier");
    expect(await mode("answer-for-me")).toBe("classifier");
    for (const strict of ["read-only", "require-approval", "edits-only", "explicit"]) {
      expect(await mode(strict)).toBeUndefined();
    }
    // The Read-only overlay forces strict and sets the read-only shell.
    const sid = await svc.createSession({ agentConfig: baseCfg("read-only") });
    const p = paramsOf(sid);
    const o = shellOverlayOption(p, shellTerminalOption(p));
    expect(o?.readOnlyShell).toBe(true);
    expect(o?.allowlistMode).toBe("strict");
  });

  it("a desk user's own allowed-commands list keeps strict under Auto", async () => {
    const sid = await svc.createSession({ agentConfig: { ...baseCfg("auto"), terminalShellAllowedCommands: "ls, cat" } });
    const terminal = shellTerminalOption(paramsOf(sid));
    expect(terminal === true ? undefined : terminal.allowlistMode).toBeUndefined();
  });

  it("the classifier mode reaches the built agent's recorded config", async () => {
    const sid = await svc.createSession({ agentConfig: baseCfg("auto") });
    const builder = await cortexAgentBuilder({ ...paramsOf(sid), testScenario: [{ text: "ok" }] });
    expect(JSON.stringify(builder.toConfig())).toContain('"allowlistMode":"classifier"');
  });

  it("a registered MCP server keeps discover disclosure, focusedTools, and adds <server>/* under auto (not read-only)", () => {
    insertMcpServer(db, "srv-x", { name: "x", transport: "stdio", command: "echo", args: [] });
    replaceMcpCachedTools(db, "srv-x", [{ toolName: "x/search", description: "Search" }]);
    const auto = surfaceOf({ toolPosture: "auto" });
    const ro = surfaceOf({ toolPosture: "read-only" });
    expect(auto.disclosure).toBe("discover");
    expect(auto.mergedTools).toContain("x/*");
    expect(ro.disclosure).toBe("discover");
    expect(ro.mergedTools).not.toContain("x/*");
    expect(surfaceOf({ toolPosture: "auto", horizonProfile: "long" }).disclosure).toBe("auto");
  });

  it("http-get and crypto-price are not in the lean core", () => {
    expect(LEAN_CORE_BUILTINS.has("http-get")).toBe(false);
    expect(LEAN_CORE_BUILTINS.has("crypto-price")).toBe(false);
  });

  it("promotes http-get into focusedTools when the prompt has a URL or HTTP/API fetch intent and keeps it deferred otherwise", () => {
    expect(promptHasHttpFetchIntent("Fetch http://127.0.0.1:1234/api/v1/deployments?limit=40")).toBe(true);
    expect(promptHasHttpFetchIntent("Query the API endpoint for deployments")).toBe(true);
    expect(promptHasHttpFetchIntent("Read a.txt and list files in the workspace")).toBe(false);

    for (const toolPosture of ["auto", "answer-for-me", "read-only"]) {
      const withUrl = chatPostureParams(
        { provider: "test", toolPosture },
        db,
        { prompt: "Fetch http://127.0.0.1:1234/api/v1/deployments?limit=40" },
      );
      expect(withUrl.focusedTools).toContain("http-get");

      const withoutUrl = chatPostureParams(
        { provider: "test", toolPosture },
        db,
        { prompt: "Read a.txt and summarize its contents" },
      );
      expect(withoutUrl.focusedTools).not.toContain("http-get");
    }
  });

  it("Read-only offers the shell as the read-only preset, focuses minimal read core on short-horizon Turn 0, and omits write tools", () => {
    const p = surfaceOf({ toolPosture: "read-only" });
    expect(p.mergedTools).toContain("shell-execute");
    expect(p.mergedTools).toEqual(
      expect.arrayContaining(["file-read", "list-directory", "grep", "web-search", "http-get", "crypto-price"]),
    );
    expect(p.focusedTools).toEqual(
      expect.arrayContaining(["shell-execute", "file-read", "list-directory", "grep"]),
    );
    for (const deferred of ["crypto-price", "http-get", "web-search", "load_mcp_server"]) {
      expect(p.focusedTools).not.toContain(deferred);
    }
    expect(p.shellReadOnly).toBe(true);
    for (const w of ["file-write", "file-edit", "code-execute"]) expect(p.mergedTools).not.toContain(w);
    expect(p.approvalPolicy).toBeUndefined();

    // Long-horizon read-only still focuses secondary read built-ins upfront.
    const longP = surfaceOf({ toolPosture: "read-only", horizonProfile: "long" });
    expect(longP.focusedTools).toEqual(
      expect.arrayContaining(["shell-execute", "file-read", "list-directory", "grep", "web-search", "http-get", "crypto-price"]),
    );
  });

  it("require-approval and edits-only keep the default approval policy and no shell", () => {
    for (const toolPosture of ["require-approval", "edits-only"]) {
      const p = surfaceOf({ toolPosture });
      expect(p.approvalPolicy).toEqual({ mode: "detach" });
      expect(p.mergedTools).not.toContain("shell-execute");
    }
  });

  it("the chat build forwards the read-only shell flag only for Read-only", async () => {
    const ro = await svc.createSession({ agentConfig: baseCfg("read-only") });
    const auto = await svc.createSession({ agentConfig: baseCfg("auto") });
    expect(paramsOf(ro).terminalShellReadOnly).toBe(true);
    expect(paramsOf(auto).terminalShellReadOnly).toBeUndefined();
  });
});

describe("built agent behavior (scripted, zero tokens)", () => {
  it("Auto runs a classified shell write and a workspace file-write with no approval", async () => {
    const r = await runScript("auto", [
      { toolCall: { name: "shell-execute", args: { command: "ls" } } },
      { toolCall: { name: "shell-execute", args: { command: "touch made-by-shell.txt" } } },
      { toolCall: { name: "file-write", args: { path: join(ws, "out.txt"), content: "x" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(r.output)).not.toContain("awaiting human approval");
    expect(observationsOf(r)).toContain("a.txt"); // `ls` ran
    expect(existsSync(join(ws, "made-by-shell.txt"))).toBe(true);
    expect(existsSync(join(ws, "out.txt"))).toBe(true);
  });

  it("Auto runs git status and a file-edit with no prompt", async () => {
    const r = await runScript("auto", [
      { toolCall: { name: "shell-execute", args: { command: "git status" } } },
      { toolCall: { name: "file-edit", args: { path: join(ws, "a.txt"), oldText: "hello", newText: "edited" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(r.output)).not.toContain("awaiting human approval");
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("edited");
  });

  it("Auto allows compound curl -o /tmp/deployments.json + wc -c + head as effect write without awaiting-approval in a session scratch root", async () => {
    const scratchBase = join(tmpdir(), "rax-scratch");
    mkdirSync(scratchBase, { recursive: true });
    const scratchRoot = mkdtempSync(join(scratchBase, "cortex-curl-write-"));
    const exactCmd =
      'curl -s http://127.0.0.1:1234/api/v1/deployments?limit=40 -o /tmp/deployments.json && echo "bytes: $(wc -c < /tmp/deployments.json)" && head -c 500 /tmp/deployments.json';

    const classified = classifyShellCommand(exactCmd, { workspaceRoots: [scratchRoot] });
    expect(classified.effect).toBe("write");

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ deployments: [{ id: "dep-1", status: "ok" }] }),
    });
    const liveCmd = exactCmd.replace("127.0.0.1:1234", `127.0.0.1:${srv.port}`);
    try {
      expect(classifyShellCommand(liveCmd, { workspaceRoots: [scratchRoot] }).effect).toBe("write");
      const sid = await svc.createSession({
        agentConfig: { provider: "test", model: "test-model", enableTools: true, workspace: scratchRoot, toolPosture: "auto" },
      });
      const builder = await cortexAgentBuilder({
        ...paramsOf(sid),
        workspace: scratchRoot,
        testScenario: [
          { toolCall: { name: "shell-execute", args: { command: liveCmd } } },
          { text: "FINAL ANSWER: fetched deployments." },
        ],
      });
      const agent = await builder.build();
      try {
        const r = await agent.run("Fetch deployments");
        expect(String(r.output)).not.toContain("awaiting human approval");
        expect(observationsOf(r)).toContain("bytes:");
        expect(observationsOf(r)).toContain("dep-1");
      } finally {
        await agent.dispose();
      }
    } finally {
      srv.stop(true);
      rmSync("/tmp/deployments.json", { force: true });
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  it("Auto pauses a destructive shell command for approval, never refuses it (the file stays)", async () => {
    // `rm` itself is on the shell's hard block-list (refused whatever the posture), so the
    // destructive calls here are ones the block-list lets through and the classifier rates destructive.
    for (const command of ["git reset --hard HEAD", "git clean -fd"]) {
      const r = await runScript("auto", [
        { toolCall: { name: "shell-execute", args: { command } } },
        { text: "FINAL ANSWER: done." },
      ]);
      expect(String(r.output)).toContain("awaiting human approval");
      expect(existsSync(join(ws, "a.txt"))).toBe(true);
    }
  });

  it("Auto pauses an unfamiliar program (bun) for approval instead of refusing it as not in the allowlist", async () => {
    const r = await runScript("auto", [
      { toolCall: { name: "shell-execute", args: { command: "bun --version" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(r.output)).toContain("awaiting human approval");
    expect(String(r.output)).not.toContain("allowed commands list");
  });

  it("classifier mode lets a read program past the allow-list that strict refuses (gh is not on it)", async () => {
    const script: TestTurn[] = [
      { toolCall: { name: "shell-execute", args: { command: "gh --version" } } },
      { text: "FINAL ANSWER: done." },
    ];
    const auto = await runScript("auto", script);
    expect(observationsOf(auto)).not.toContain("allowed commands list");
    expect(String(auto.output)).not.toContain("awaiting human approval");
    // Control arm: the same call under a desk user's own allow-list (strict) is refused by the allow-list.
    const strict = await runScript("auto", script, { terminalShellAllowedCommands: "ls, cat" });
    expect(observationsOf(strict)).toContain("allowed commands list");
  });

  it("Edits-only allows file-edit and file-write with no prompt and pauses the shell", async () => {
    const sid = await svc.createSession({ agentConfig: baseCfg("edits-only") });
    const p = paramsOf(sid);
    const withShell: BuildCortexAgentParams = { ...p, terminalTools: true, tools: [...(p.tools ?? []), "shell-execute"] };
    const run = async (scenario: TestTurn[]) => {
      const agent = await (await cortexAgentBuilder({ ...withShell, testScenario: scenario })).build();
      try {
        return await agent.run("go");
      } finally {
        await agent.dispose();
      }
    };
    const edits = await run([
      { toolCall: { name: "file-write", args: { path: join(ws, "w.txt"), content: "x" } } },
      { toolCall: { name: "file-edit", args: { path: join(ws, "a.txt"), oldText: "hello", newText: "bye" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(edits.output)).not.toContain("awaiting human approval");
    expect(existsSync(join(ws, "w.txt"))).toBe(true);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("bye");
    const shell = await run([
      { toolCall: { name: "shell-execute", args: { command: "mkdir held-dir" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(shell.output)).toContain("awaiting human approval");
    expect(existsSync(join(ws, "held-dir"))).toBe(false);
  });

  it("Read-only runs ls and refuses rm, a redirect and a write", async () => {
    const r = await runScript("read-only", [
      { toolCall: { name: "shell-execute", args: { command: "ls" } } },
      { toolCall: { name: "shell-execute", args: { command: "rm a.txt" } } },
      { toolCall: { name: "shell-execute", args: { command: "echo hi > b.txt" } } },
      { toolCall: { name: "shell-execute", args: { command: "touch c.txt" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(observationsOf(r)).toContain("a.txt");
    expect(existsSync(join(ws, "a.txt"))).toBe(true);
    expect(existsSync(join(ws, "b.txt"))).toBe(false);
    expect(existsSync(join(ws, "c.txt"))).toBe(false);
  });

  it("require-approval still pauses a workspace write", async () => {
    const r = await runScript("require-approval", [
      { toolCall: { name: "file-write", args: { path: join(ws, "held.txt"), content: "x" } } },
      { text: "FINAL ANSWER: done." },
    ]);
    expect(String(r.output)).toContain("awaiting human approval");
    expect(existsSync(join(ws, "held.txt"))).toBe(false);
  });

  it("Auto discovers crypto-price on demand via discover-tools while keeping it out of built focusedTools", async () => {
    const sid = await svc.createSession({ agentConfig: baseCfg("auto") });
    const builder = await cortexAgentBuilder({
      ...paramsOf(sid),
      testScenario: [
        { toolCall: { name: "discover-tools", args: { query: "crypto price market data" } } },
        { text: "FINAL ANSWER: discovered." },
      ],
    });
    const builtTools = builder.toConfig().tools;
    expect(builtTools?.allowedTools).toEqual(expect.arrayContaining(["crypto-price", "http-get"]));
    expect(builtTools?.allowedTools).not.toContain("code-execute");
    expect(builtTools?.focusedTools).not.toContain("crypto-price");
    expect(builtTools?.focusedTools).not.toContain("http-get");
    expect(builtTools?.focusedTools).not.toContain("code-execute");

    const agent = await builder.build();
    try {
      const r = await agent.run("go");
      const obs = observationsOf(r);
      expect(obs).toContain("crypto-price");
      expect(obs).not.toContain("code-execute");
    } finally {
      await agent.dispose();
    }
  });
});

describe("run token for the shell", () => {
  const creds = () => {
    const tokens = createRunTokenService({ onFact: () => undefined });
    return { tokens, credentials: { tokens, cortexUrl: () => "http://127.0.0.1:4321" } };
  };

  it("a lease mints a posture-scoped token, exposes the env, and revokes on end", () => {
    const { tokens, credentials } = creds();
    const ro = openShellLease(credentials, { runKey: "run-ro", posture: "read-only" });
    ro.begin();
    expect(ro.env.CORTEX_URL).toBe("http://127.0.0.1:4321");
    expect(tokens.authenticate(ro.env.CORTEX_RUN_TOKEN!)?.scopes).toEqual(["read"]);
    const token = ro.env.CORTEX_RUN_TOKEN!;
    ro.end();
    expect(tokens.authenticate(token)).toBeUndefined();
    expect(ro.env.CORTEX_RUN_TOKEN).toBeUndefined();

    const auto = openShellLease(credentials, { runKey: "run-auto", posture: "auto" });
    auto.begin();
    expect(tokens.authenticate(auto.env.CORTEX_RUN_TOKEN!)?.scopes).toEqual(["read", "write"]);
    auto.end();
    auto.end(); // twice is safe
  });

  it("begin again replaces the previous token (one live token per lease)", () => {
    const { tokens, credentials } = creds();
    const lease = openShellLease(credentials, { runKey: "run-x", posture: "auto" });
    lease.begin();
    const first = lease.env.CORTEX_RUN_TOKEN!;
    lease.begin();
    expect(lease.env.CORTEX_RUN_TOKEN).not.toBe(first);
    expect(tokens.authenticate(first)).toBeUndefined();
    expect(tokens.authenticate(lease.env.CORTEX_RUN_TOKEN!)).toBeDefined();
  });

  it("no lease without credentials or without a shell", () => {
    const { credentials } = creds();
    const withShell = { terminalTools: true };
    expect(shellLeaseForBuild(undefined, withShell, { runKey: "k", posture: "auto" })).toBeUndefined();
    expect(shellLeaseForBuild(credentials, {}, { runKey: "k", posture: "auto" })).toBeUndefined();
    expect(shellLeaseForBuild(credentials, withShell, { runKey: "k", posture: "auto" })).toBeDefined();
  });

  it("the token reaches the built shell and is revoked after each of two turns", async () => {
    const { tokens, credentials } = creds();
    svc.attachRunShellCredentials(credentials);
    // The shell writes what it sees into the workspace; the file is the proof the env reached it.
    const dump = (n: number) => ({
      toolCall: { name: "shell-execute", args: { command: `printenv CORTEX_RUN_TOKEN CORTEX_URL > env-${n}.txt` } },
    });
    const sid = await svc.createSession({
      agentConfig: {
        provider: "test",
        model: "test-model",
        enableTools: true,
        workspace: ws,
        toolPosture: "explicit",
        askBeforeRiskyTools: false,
        terminalTools: true,
        terminalShellAdditionalCommands: "printenv",
        testScenario: [dump(1), { text: "FINAL ANSWER: one." }, dump(2), { text: "FINAL ANSWER: two." }],
      },
    });
    const seen: string[] = [];
    for (const [i, message] of ["first", "second"].entries()) {
      await svc.chat(sid, message);
      const file = join(ws, `env-${i + 1}.txt`);
      expect(existsSync(file)).toBe(true);
      const [token, url] = readFileSync(file, "utf8").trim().split("\n");
      expect(token).toMatch(/^cortex_run_/); // the shell saw CORTEX_RUN_TOKEN
      expect(url).toBe("http://127.0.0.1:4321");
      seen.push(token!);
      expect(tokens.authenticate(token!)).toBeUndefined(); // revoked in the turn's finally
    }
    expect(seen[0]).not.toBe(seen[1]); // a fresh token per turn on the one cached agent
    const minted = tokens.recent().filter((f) => f.kind === "token_minted");
    expect(minted.length).toBeGreaterThanOrEqual(2);
  });

  it("a chat turn's token is bound from server records: Home Chat, worker chat, never session config", async () => {
    const { tokens, credentials } = creds();
    svc.attachRunShellCredentials(credentials);
    const created = await createAutonomic(db, idleGateway, { id: "alpha", name: "Alpha", provider: "test", toolPosture: "explicit" });
    expect("error" in created).toBe(false);
    const home = ensureBotHomeSession(db, "alpha");
    if (!home.ok) throw new Error("no home session");
    const spawned = spawnBotWorker(db, "alpha", { name: "Scout" });
    if (!spawned.ok) throw new Error(spawned.error);
    const agentConfig = {
      provider: "test",
      model: "test-model",
      enableTools: true,
      workspace: ws,
      toolPosture: "explicit",
      askBeforeRiskyTools: false,
      terminalTools: true,
      testScenario: [{ text: "FINAL ANSWER: ok." }],
    };
    // A plain chat that claims to be a Bot in its own config stays unbound.
    const plain = await svc.createSession({ agentConfig: { ...agentConfig, botId: "alpha", parentBotId: "alpha" } });
    const boundBotIds = async (sessionId: string) => {
      await svc.updateSessionConfig(sessionId, agentConfig);
      const before = tokens.recent().length;
      await svc.chat(sessionId, "go");
      return tokens.recent().slice(before).flatMap((f) => (f.kind === "token_minted" ? [f.botId] : []));
    };
    expect(await boundBotIds(home.homeSessionId)).toEqual(["alpha"]);
    expect(await boundBotIds(spawned.worker.sessionId)).toEqual(["alpha"]);
    expect(await boundBotIds(plain)).toEqual([undefined]);
    // The claim was really stored: the turn above ran with it and stayed unbound.
    expect(getChatSession(db, plain)?.agentConfig).toMatchObject({ botId: "alpha", parentBotId: "alpha" });
  });

  it("the token never enters the AgentConfig the build records", async () => {
    const { credentials } = creds();
    const lease = openShellLease(credentials, { runKey: "k", posture: "auto" });
    lease.begin();
    const builder = await cortexAgentBuilder({
      provider: "test",
      testScenario: [{ text: "ok" }],
      tools: ["shell-execute"],
      terminalTools: true,
      workspace: ws,
      terminalShellEnv: lease.env,
    });
    expect(JSON.stringify(builder.toConfig())).not.toContain(lease.env.CORTEX_RUN_TOKEN!);
    lease.end();
  });
});

describe("verify command", () => {
  it("the shell config trusts exactly the verify command and keeps the rest classified", () => {
    const o = shellTerminalOption({ harness: { verifyCommand: "bun test" } });
    expect(o).not.toBe(true);
    if (o !== true) {
      expect(o.trustedCommands).toEqual(["bun test"]);
      expect(o.additionalCommands).toEqual(["bun"]);
    }
    expect(shellTerminalOption({})).toBe(true);
    expect(shellOverlayOption({}, true)).toBeUndefined();
  });

  it("Read-only drops trusted commands and sets the read-only shell", () => {
    const params = { harness: { verifyCommand: "bun test" } };
    const o = shellOverlayOption({ terminalShellReadOnly: true }, shellTerminalOption(params));
    expect(o?.readOnlyShell).toBe(true);
    expect(o?.trustedCommands).toBeUndefined();
  });

  it("the overlay adds only env and keeps the data path's lists", () => {
    const base = shellTerminalOption({ harness: { verifyCommand: "bun test" } });
    const o = shellOverlayOption({ terminalShellEnv: { CORTEX_RUN_TOKEN: "t" } }, base);
    expect(o?.env).toEqual({ CORTEX_RUN_TOKEN: "t" });
    expect(o?.trustedCommands).toEqual(["bun test"]);
  });

  it("Settings value persists, fills the harness, and a per-agent value wins", async () => {
    expect(withSettingsVerifyCommand(db, undefined)).toBeUndefined();
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "  bun test  " }));
    expect(withSettingsVerifyCommand(db, undefined)).toEqual({ verifyCommand: "bun test" });
    expect(withSettingsVerifyCommand(db, { actionGrounding: true })).toEqual({ actionGrounding: true, verifyCommand: "bun test" });
    expect(withSettingsVerifyCommand(db, { verifyCommand: "tsc --noEmit" })).toEqual({ verifyCommand: "tsc --noEmit" });
  });

  it("reaches the built chat agent's harness config and the exit gate", async () => {
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "echo verified" }));
    const sid = await svc.createSession({ agentConfig: baseCfg("auto") });
    const p = paramsOf(sid);
    expect(p.harness?.verifyCommand).toBe("echo verified");
    const builder = await cortexAgentBuilder({ ...p, testScenario: [{ text: "ok" }] });
    expect(JSON.stringify(builder.toConfig())).toContain("echo verified");
  });

  it("the exit gate runs it after a workspace edit: a failing command keeps the run from succeeding", async () => {
    const script: TestTurn[] = [
      { toolCall: { name: "shell-execute", args: { command: "touch made.txt" } } },
      { text: "FINAL ANSWER: done." },
    ];
    const ok = await runScript("auto", script, { harness: { verifyCommand: "ls made.txt" } });
    const bad = await runScript("auto", script, { harness: { verifyCommand: "ls no-such-file.txt" } });
    expect(ok.success).toBe(true);
    expect(bad.success).toBe(false);
    expect(String(bad.error ?? bad.output)).toContain("no-such-file");
  });

  it("a tools-off chat gets no verify command", async () => {
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "echo verified" }));
    const sid = await svc.createSession({ agentConfig: { provider: "test", toolPosture: "explicit", enableTools: false } });
    expect(paramsOf(sid).harness?.verifyCommand).toBeUndefined();
  });

  it("settings.update refuses verifyCommand (operator-only) and settings.get returns it", async () => {
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "bun test" }));
    const update = SETTINGS_OPS.find((o) => o.id === "settings.update")!;
    const get = SETTINGS_OPS.find((o) => o.id === "settings.get")!;
    const deps = { db, ollamaEndpoint: { get: () => undefined }, providerKeys: { list: () => ({ ok: true, value: [] }) }, notify: () => undefined } as never;
    const refused = await Effect.runPromise(
      Effect.either((update as unknown as { run: (d: never, i: unknown) => Effect.Effect<unknown, { code: string }> }).run(deps, { patch: { verifyCommand: "rm -rf x" } })),
    );
    expect(refused._tag).toBe("Left");
    if (refused._tag === "Left") expect(refused.left.code).toBe("operator-only");
    const got = (await Effect.runPromise((get as unknown as { run: (d: never, i: unknown) => Effect.Effect<{ preferences: { verifyCommand: string } }> }).run(deps, {}))) as { preferences: { verifyCommand: string } };
    expect(got.preferences.verifyCommand).toBe("bun test");
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("hello");
  });
});
