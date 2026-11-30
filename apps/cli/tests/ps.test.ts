import { describe, test, expect } from "bun:test";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RunStoreLive, RunStoreService, defaultDurableRunsDir } from "@reactive-agents/runtime";
import { collectRuns, discoverDbPaths } from "../src/commands/ps.js";

describe("rax ps", () => {
  test("collects runs across db paths with status filter", async () => {
    const dbPath = `/tmp/claude-1000/ps-${Date.now()}.db`;
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createRun({ runId: "r-live", agentId: "a", task: "long task", configHash: "h" });
        yield* store.createRun({ runId: "r-done", agentId: "a", task: "done task", configHash: "h" });
        yield* store.setStatus("r-done", "completed");
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    const active = await collectRuns([dbPath], { all: false });
    expect(active.map((r) => r.runId)).toEqual(["r-live"]);
    const all = await collectRuns([dbPath], { all: true });
    expect(all).toHaveLength(2);
  });

  test("default filter excludes every terminal status, --all includes them", async () => {
    const dbPath = `/tmp/claude-1000/ps-terminal-${Date.now()}.db`;
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createRun({ runId: "r-running", agentId: "a", task: "t", configHash: "h" });
        yield* store.createRun({ runId: "r-paused", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("r-paused", "paused");
        yield* store.createRun({ runId: "r-awaiting-approval", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("r-awaiting-approval", "awaiting-approval");
        yield* store.createRun({ runId: "r-awaiting-interaction", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("r-awaiting-interaction", "awaiting-interaction");
        yield* store.createRun({ runId: "r-completed", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("r-completed", "completed");
        yield* store.createRun({ runId: "r-failed", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("r-failed", "failed");
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    const active = await collectRuns([dbPath], { all: false });
    expect(new Set(active.map((r) => r.runId))).toEqual(
      new Set(["r-running", "r-paused", "r-awaiting-approval", "r-awaiting-interaction"]),
    );
    const all = await collectRuns([dbPath], { all: true });
    expect(all).toHaveLength(6);
  });

  test("surfaces fork lineage when present", async () => {
    const dbPath = `/tmp/claude-1000/ps-fork-${Date.now()}.db`;
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createRun({
          runId: "r-fork",
          agentId: "a",
          task: "t",
          configHash: "h",
          forkedFrom: "r-parent",
          forkedAtIteration: 3,
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    const rows = await collectRuns([dbPath], { all: false });
    expect(rows[0]?.forkedFrom).toBe("r-parent");
    expect(rows[0]?.forkedAtIteration).toBe(3);
  });

  test("discovers runs.db under REACTIVE_AGENTS_RUNS_DIR as well as ~/.reactive-agents", () => {
    const root = mkdtempSync(join(tmpdir(), "rax-ps-discover-"));
    try {
      const home = join(root, "home");
      const runsDir = join(root, "runs");
      // The write path's layout: `<base>/<agentId>/runs.db` (defaultDurableRunsDir).
      const homeDb = join(home, ".reactive-agents", "agent-a", "runs.db");
      const prev = process.env["REACTIVE_AGENTS_RUNS_DIR"];
      process.env["REACTIVE_AGENTS_RUNS_DIR"] = runsDir;
      let envDb: string;
      try {
        // Where the runtime writes under the override.
        envDb = join(defaultDurableRunsDir("agent-b"), "runs.db");
      } finally {
        if (prev === undefined) delete process.env["REACTIVE_AGENTS_RUNS_DIR"];
        else process.env["REACTIVE_AGENTS_RUNS_DIR"] = prev;
      }
      expect(envDb.startsWith(runsDir)).toBe(true);
      for (const db of [homeDb, envDb]) {
        mkdirSync(dirname(db), { recursive: true });
        writeFileSync(db, "");
      }

      expect(new Set(discoverDbPaths({ REACTIVE_AGENTS_RUNS_DIR: runsDir }, home))).toEqual(
        new Set([homeDb, envDb]),
      );
      // Unset or empty: only the home base.
      expect(discoverDbPaths({}, home)).toEqual([homeDb]);
      expect(discoverDbPaths({ REACTIVE_AGENTS_RUNS_DIR: "" }, home)).toEqual([homeDb]);
      // The override pointing at the home base: listed once.
      expect(discoverDbPaths({ REACTIVE_AGENTS_RUNS_DIR: join(home, ".reactive-agents") }, home)).toEqual([homeDb]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
