import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive } from "../services/runner-service.js";
import {
  RAX_SCRATCH_DIR_NAME,
  SCRATCH_DIR_NAME,
  defaultScratchBaseDir,
  resolveSessionScratchDir,
} from "../services/session-scratch-dir.js";
import { trustRouter } from "../api/trust.js";
import type { CortexOpDeps } from "../ops/types.js";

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
  it("defaults to <realTmpdir>/rax-scratch/<safeId> (leaving <dataDir>/scratch untouched), keeps agent_config clean, and deletes idempotently", async () => {
    const dataDir = makeTempDir("cortex-data-dir-");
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

    const defaultBase = defaultScratchBaseDir();
    expect(defaultBase).toBe(join(realpathSync(tmpdir()), RAX_SCRATCH_DIR_NAME));
    const scratch = resolveSessionScratchDir(defaultBase, sessionId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    expect(existsSync(scratch.dir)).toBe(true);
    // Legacy <dataDir>/scratch must remain completely untouched.
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(scratch.dir).mode & 0o777).toBe(0o700);
    }

    // Stored config must NOT persist the scratch directory.
    const row = getChatSession(db, sessionId);
    expect(row).not.toBeNull();
    expect(row!.agentConfig.workspace).toBeUndefined();
    const serialized = JSON.stringify(row!.agentConfig);
    expect(serialized).not.toContain(scratch.dir);
    expect(serialized).not.toContain(RAX_SCRATCH_DIR_NAME);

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

  it("routes relative file-write and file-read into <scratchBaseDir>/<safeId> with <dataDir>/scratch untouched", async () => {
    const dataDir = makeTempDir("cortex-data-dir-");
    const scratchBaseDir = join(makeTempDir("cortex-scratch-base-"), RAX_SCRATCH_DIR_NAME);
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { dataDir, scratchBaseDir });

    const sessionId = await svc.createSession({
      name: "relative-io",
      agentConfig: {
        provider: "test",
        toolPosture: "auto",
        tools: ["file-write", "file-read"],
        durableRuns: { enabled: false },
        testScenario: [
          { toolCall: { name: "file-write", args: { path: "note.txt", content: "scratch-roundtrip-ok" } } },
          { toolCall: { name: "file-read", args: { path: "note.txt" } } },
          { text: "Wrote and read note.txt successfully." },
        ],
      },
    });

    const result = await svc.chat(sessionId, "Write note.txt and read it back");
    expect(result.reply).toContain("note.txt");

    const scratch = resolveSessionScratchDir(scratchBaseDir, sessionId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    expect(existsSync(join(scratch.dir, "note.txt"))).toBe(true);
    expect(readFileSync(join(scratch.dir, "note.txt"), "utf8")).toBe("scratch-roundtrip-ok");
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);

    await svc.deleteSession(sessionId);
    await svc.disposeAll();
    db.close();
  });

  it("lazily re-creates the session scratch dir on a resumed turn if OS pruned /tmp between turns", async () => {
    const scratchBaseDir = join(makeTempDir("cortex-lazy-resume-"), RAX_SCRATCH_DIR_NAME);
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { scratchBaseDir });

    const sessionId = await svc.createSession({
      name: "lazy-resume",
      agentConfig: {
        provider: "test",
        toolPosture: "auto",
        tools: ["file-write", "file-read"],
        durableRuns: { enabled: false },
        testScenario: [
          { text: "Turn 1 complete." },
          { toolCall: { name: "file-write", args: { path: "resumed.txt", content: "recreated" } } },
          { text: "Turn 2 wrote resumed.txt." },
        ],
      },
    });

    // Turn 1 builds and caches the session and creates its scratch dir.
    await svc.chat(sessionId, "hello turn 1");
    const scratch = resolveSessionScratchDir(scratchBaseDir, sessionId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;
    expect(existsSync(scratch.dir)).toBe(true);

    // Simulate OS /tmp pruning removing the directory while the session stays cached.
    rmSync(scratch.dir, { recursive: true, force: true });
    expect(existsSync(scratch.dir)).toBe(false);

    // Turn 2 lazily re-creates the scratch dir with 0o700 and executes file-write inside it.
    await svc.chat(sessionId, "write resumed.txt on turn 2");
    expect(existsSync(scratch.dir)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(scratch.dir).mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(join(scratch.dir, "resumed.txt"), "utf8")).toBe("recreated");

    await svc.deleteSession(sessionId);
    await svc.disposeAll();
    db.close();
  });

  it("preserves explicit workspace and explicit terminalShellOptions.cwd without creating a scratch dir", async () => {
    const dataDir = makeTempDir();
    const scratchBaseDir = join(makeTempDir("cortex-scratch-base-"), RAX_SCRATCH_DIR_NAME);
    const explicitWs = makeTempDir("cortex-explicit-ws-");
    const explicitCwd = makeTempDir("cortex-explicit-cwd-");
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { dataDir, scratchBaseDir });

    const wsSession = await svc.createSession({
      name: "with-ws",
      agentConfig: {
        provider: "test",
        toolPosture: "auto",
        tools: ["file-write", "file-read"],
        workspace: explicitWs,
        durableRuns: { enabled: false },
        testScenario: [
          { toolCall: { name: "file-write", args: { path: "attached.txt", content: "in-workspace" } } },
          { text: "Wrote attached.txt." },
        ],
      },
    });
    await svc.chat(wsSession, "write attached.txt");
    expect(existsSync(join(explicitWs, "attached.txt"))).toBe(true);
    expect(readFileSync(join(explicitWs, "attached.txt"), "utf8")).toBe("in-workspace");
    expect(existsSync(join(scratchBaseDir, wsSession))).toBe(false);
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);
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
    expect(existsSync(join(scratchBaseDir, cwdSession))).toBe(false);
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);
    expect(getChatSession(db, cwdSession)!.agentConfig.workspace).toBeUndefined();

    await svc.disposeAll();
    db.close();
  });

  it("isolates workspace trust grants across per-session scratch dirs and keeps unattached sessions free of workspace trust prompts", async () => {
    const scratchBaseDir = join(makeTempDir("cortex-trust-iso-"), RAX_SCRATCH_DIR_NAME);
    const db = openDatabase(":memory:");
    const svc = new ChatSessionService(db, { scratchBaseDir });
    const app = trustRouter({ db } as unknown as CortexOpDeps);

    const sessionA = await svc.createSession({
      name: "session-a",
      agentConfig: { provider: "test", tools: ["file-read"] },
    });
    const sessionB = await svc.createSession({
      name: "session-b",
      agentConfig: { provider: "test", tools: ["file-read"] },
    });

    await svc.chat(sessionA, "ping A");
    await svc.chat(sessionB, "ping B");

    // Neither unattached session persists a workspace path, so workspace-trust UI never prompts for scratch dirs.
    expect(getChatSession(db, sessionA)!.agentConfig.workspace).toBeUndefined();
    expect(getChatSession(db, sessionB)!.agentConfig.workspace).toBeUndefined();

    const scratchA = resolveSessionScratchDir(scratchBaseDir, sessionA);
    const scratchB = resolveSessionScratchDir(scratchBaseDir, sessionB);
    expect(scratchA.ok && scratchB.ok).toBe(true);
    if (!scratchA.ok || !scratchB.ok) return;

    // Granting workspace trust on session A's scratch dir must NOT authorize session B's scratch dir.
    const grantRes = (await app
      .handle(
        new Request("http://localhost/api/trust/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: scratchA.dir }),
        }),
      )
      .then((r) => r.json())) as { status: { trusted: boolean } };
    expect(grantRes.status.trusted).toBe(true);

    const checkA = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces/check?path=${encodeURIComponent(scratchA.dir)}`,
        ),
      )
      .then((r) => r.json())) as { trusted: boolean };
    const checkB = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces/check?path=${encodeURIComponent(scratchB.dir)}`,
        ),
      )
      .then((r) => r.json())) as { trusted: boolean };

    expect(checkA.trusted).toBe(true);
    expect(checkB.trusted).toBe(false);

    await svc.deleteSession(sessionA);
    await svc.deleteSession(sessionB);
    await svc.disposeAll();
    db.close();
  });
});

describe("CortexRunnerService desk run scratch workspace wiring", () => {
  it("injects a per-run scratch root for unattached desk runs without persisting it into launchParamsJson or touching <dataDir>/scratch", async () => {
    const dataDir = makeTempDir("cortex-runner-data-");
    const scratchBaseDir = join(makeTempDir("cortex-runner-scratch-"), RAX_SCRATCH_DIR_NAME);
    const db = openDatabase(":memory:");
    const storeLayer = CortexStoreServiceLive(db);
    const ingestLayer = Layer.succeed(CortexIngestService, {
      handleEvent: () => Effect.void,
      getRecentEvents: () => Effect.succeed([]),
      getRunEvents: () => Effect.succeed([]),
    } as unknown as CortexIngestService["Type"]);

    const runnerLayer = makeCortexRunnerServiceLive({ db, dataDir, scratchBaseDir }).pipe(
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

    const scratch = resolveSessionScratchDir(scratchBaseDir, runId);
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);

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
