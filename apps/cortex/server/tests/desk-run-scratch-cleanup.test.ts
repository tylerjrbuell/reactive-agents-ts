// Run: bun run repo test apps/cortex/server/tests/desk-run-scratch-cleanup.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/schema.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive, type LaunchParams } from "../services/runner-service.js";
import { resolveSessionScratchDir } from "../services/session-scratch-dir.js";

const tempRoots: string[] = [];
const dbs: Array<ReturnType<typeof openDatabase>> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOOLS: Pick<LaunchParams, "tools" | "terminalTools"> = {
  tools: ["file-write", "file-read", "code-execute", "shell-execute"],
  terminalTools: true,
};

function startRun(dataDir: string, params: Partial<LaunchParams>) {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const ingestLayer = Layer.succeed(CortexIngestService, {
    handleEvent: () => Effect.void,
    getRecentEvents: () => Effect.succeed([]),
    getRunEvents: () => Effect.succeed([]),
  } as unknown as CortexIngestService["Type"]);
  const runnerLayer = makeCortexRunnerServiceLive({ db, dataDir }).pipe(
    Layer.provide(Layer.merge(CortexStoreServiceLive(db), ingestLayer)),
  );
  return Effect.runPromise(
    Effect.flatMap(CortexRunnerService, (runner) => runner.start({ prompt: "go", provider: "test", ...params })).pipe(
      Effect.provide(runnerLayer),
    ),
  );
}

/** Poll a condition on a short interval; the run settles off the request, so cleanup is observed, not awaited. */
async function eventually(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

describe("desk run scratch directory cleanup", () => {
  it("creates scratch/<runId> for the run and removes it once the run completes", async () => {
    const dataDir = makeTempDir("cortex-desk-scratch-");
    const { runId } = await startRun(dataDir, { ...TOOLS, testScenario: [{ text: "hello", delayMs: 400 }] });
    const scratch = resolveSessionScratchDir(dataDir, runId);
    if (!scratch.ok) throw new Error(scratch.reason);
    expect(existsSync(scratch.dir)).toBe(true); // the slow scripted turn keeps the run live
    expect(await eventually(() => !existsSync(scratch.dir))).toBe(true);
  });

  it("removes scratch/<runId> when the run fails", async () => {
    const dataDir = makeTempDir("cortex-desk-scratch-");
    const { runId } = await startRun(dataDir, { ...TOOLS, testScenario: [{ error: "model exploded", delayMs: 300 }] });
    const scratch = resolveSessionScratchDir(dataDir, runId);
    if (!scratch.ok) throw new Error(scratch.reason);
    expect(existsSync(scratch.dir)).toBe(true);
    expect(await eventually(() => !existsSync(scratch.dir))).toBe(true);
  });

  it("removes the scratch directory when the agent cannot be built", async () => {
    const dataDir = makeTempDir("cortex-desk-scratch-");
    await expect(startRun(dataDir, { ...TOOLS, provider: "no-such-provider" })).rejects.toBeDefined();
    const scratchRoot = join(dataDir, "scratch");
    const leftovers = existsSync(scratchRoot) ? Bun.spawnSync(["ls", scratchRoot]).stdout.toString().trim() : "";
    expect(leftovers).toBe("");
  });

  it("never removes an explicit workspace the user attached", async () => {
    const dataDir = makeTempDir("cortex-desk-scratch-");
    const workspace = makeTempDir("cortex-desk-explicit-ws-");
    mkdirSync(join(workspace, "keep"), { recursive: true });
    writeFileSync(join(workspace, "keep", "notes.txt"), "mine");
    const { runId } = await startRun(dataDir, { ...TOOLS, workspace, testScenario: [{ text: "hello" }] });
    const scratch = resolveSessionScratchDir(dataDir, runId);
    if (!scratch.ok) throw new Error(scratch.reason);
    await new Promise((r) => setTimeout(r, 600)); // let the run settle and tear down
    expect(existsSync(scratch.dir)).toBe(false); // never created
    expect(existsSync(join(workspace, "keep", "notes.txt"))).toBe(true);
  });
});
