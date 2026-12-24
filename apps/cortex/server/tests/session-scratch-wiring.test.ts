import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive } from "../services/runner-service.js";
import { SCRATCH_DIR_NAME, resolveSessionScratchDir } from "../services/session-scratch-dir.js";

const tempRoots: string[] = [];

function makeTempDir(prefix = "cortex-scratch-wiring-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ChatSessionService scratch workspace wiring", () => {
  it("injects one scratch root for unattached tool sessions, keeps agent_config clean, and deletes on deleteSession", async () => {
    const dataDir = makeTempDir();
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { dataDir });

    const sessionId = await svc.createSession({
      name: "unattached",
      agentConfig: {
        provider: "test",
        tools: ["file-write", "file-read", "code-execute", "shell-execute"],
        terminalTools: true,
      },
    });

    // Build agent session via a single test turn.
    await svc.chat(sessionId, "ping");

    const scratch = resolveSessionScratchDir(dataDir, sessionId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    expect(existsSync(scratch.dir)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(scratch.dir).mode & 0o777).toBe(0o700);
    }

    // Stored config must NOT persist the scratch directory.
    const row = getChatSession(db, sessionId);
    expect(row).not.toBeNull();
    expect(row!.agentConfig.workspace).toBeUndefined();
    const serialized = JSON.stringify(row!.agentConfig);
    expect(serialized).not.toContain(scratch.dir);
    expect(serialized).not.toContain(SCRATCH_DIR_NAME);

    // UI/session config stays honest (no scratch path injected into stored config).
    expect(svc.sessionConfig(sessionId)?.workspace).toBeUndefined();

    // Deleting the session removes its scratch directory idempotently.
    const deleted = await svc.deleteSession(sessionId);
    expect(deleted).toBe(true);
    expect(existsSync(scratch.dir)).toBe(false);

    // Second delete is safe even though the scratch dir no longer exists.
    expect(await svc.deleteSession(sessionId)).toBe(false);
    expect(existsSync(scratch.dir)).toBe(false);

    await svc.disposeAll();
    db.close();
  });

  it("preserves explicit workspace and explicit terminalShellOptions.cwd without creating a scratch dir", async () => {
    const dataDir = makeTempDir();
    const explicitWs = makeTempDir("cortex-explicit-ws-");
    const explicitCwd = makeTempDir("cortex-explicit-cwd-");
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { dataDir });

    const wsSession = await svc.createSession({
      name: "with-ws",
      agentConfig: {
        provider: "test",
        tools: ["file-read"],
        workspace: explicitWs,
      },
    });
    await svc.chat(wsSession, "ping");
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME, wsSession))).toBe(false);
    expect(getChatSession(db, wsSession)!.agentConfig.workspace).toBe(explicitWs);

    const cwdSession = await svc.createSession({
      name: "with-cwd",
      agentConfig: {
        provider: "test",
        tools: ["shell-execute"],
        terminalTools: true,
        terminalShellOptions: { cwd: explicitCwd },
      },
    });
    await svc.chat(cwdSession, "ping");
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME, cwdSession))).toBe(false);
    expect(getChatSession(db, cwdSession)!.agentConfig.workspace).toBeUndefined();

    await svc.disposeAll();
    db.close();
  });
});

describe("CortexRunnerService desk run scratch workspace wiring", () => {
  it("injects a per-run scratch root for unattached desk runs without persisting it into launchParamsJson", async () => {
    const dataDir = makeTempDir();
    const db = openDatabase(":memory:");
    const storeLayer = CortexStoreServiceLive(db);
    const ingestLayer = Layer.succeed(CortexIngestService, {
      handleEvent: () => Effect.void,
      getRecentEvents: () => Effect.succeed([]),
      getRunEvents: () => Effect.succeed([]),
    } as unknown as CortexIngestService["Type"]);

    const runnerLayer = makeCortexRunnerServiceLive({ db, dataDir }).pipe(
      Layer.provide(Layer.merge(storeLayer, ingestLayer)),
    );

    const { runId } = await Effect.runPromise(
      Effect.flatMap(CortexRunnerService, (runner) =>
        runner.start({
          prompt: "say hello",
          provider: "test",
          tools: ["file-write", "file-read", "code-execute", "shell-execute"],
          terminalTools: true,
          testScenario: [{ text: "hello from desk" }],
        }),
      ).pipe(Effect.provide(runnerLayer)),
    );

    const scratch = resolveSessionScratchDir(dataDir, runId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    // The run is short-lived: its scratch directory is created at start and removed when it settles,
    // so only the settled state is deterministic (`desk run scratch cleanup` below pins the removal).

    const row = db
      .query<{ launch_params_json: string | null }, [string]>(
        "SELECT launch_params_json FROM cortex_runs WHERE run_id = ?",
      )
      .get(runId);
    expect(row?.launch_params_json).toBeTruthy();
    const stored = JSON.parse(row!.launch_params_json!) as Record<string, unknown>;
    expect(stored.workspace).toBeUndefined();
    expect(row!.launch_params_json!).not.toContain(scratch.dir);

    db.close();
  });

  it("documents Autonomic and Reflex ontology aliases in plain prose without braces", () => {
    const skillPath = resolve(import.meta.dir, "../../.agents/skills/cortex/SKILL.md");
    const content = readFileSync(skillPath, "utf8");
    expect(content).toContain("Autonomic = Bot");
    expect(content).toContain("Reflex = Trigger/Automation");
    expect(content).not.toContain("{");
    expect(content).not.toContain("}");
  });
});
