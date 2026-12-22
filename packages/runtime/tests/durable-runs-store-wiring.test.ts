// Run: bun run repo test packages/runtime/tests/durable-runs-store-wiring.test.ts
//
// `.withDurableRuns({ store })` routes every durable read and write through the
// supplied RunStore: run() and runStream() persist into it, listRuns() reads
// from it, and nothing creates `<dir>/runs.db` (nor the default runs dir).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReactiveAgents } from "../src/builder.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";
import type { RunStore } from "../src/services/run-store.js";

let dir: string;
let defaultBase: string;
let savedEnv: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "durable-store-wiring-"));
  defaultBase = mkdtempSync(join(tmpdir(), "durable-store-default-"));
  savedEnv = process.env.REACTIVE_AGENTS_RUNS_DIR;
  process.env.REACTIVE_AGENTS_RUNS_DIR = defaultBase;
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.REACTIVE_AGENTS_RUNS_DIR;
  else process.env.REACTIVE_AGENTS_RUNS_DIR = savedEnv;
  rmSync(dir, { recursive: true, force: true });
  rmSync(defaultBase, { recursive: true, force: true });
});

const agentWith = (options: Parameters<ReturnType<typeof ReactiveAgents.create>["withDurableRuns"]>[0]) =>
  ReactiveAgents.create()
    .withName("store-wiring")
    .withTestScenario([{ text: "FINAL ANSWER: done" }])
    .withMaxIterations(3)
    .withDurableRuns(options)
    .build();

describe("withDurableRuns({ store })", () => {
  it("run() persists into the supplied store and creates no runs.db", async () => {
    const store = makeInMemoryRunStore();
    const agent = await agentWith({ dir, store });
    try {
      const result = await agent.run("compute the answer");
      expect(result.success).toBe(true);
      const runs = await agent.listRuns();
      expect(runs.length).toBe(1);
      const row = await Effect.runPromise(store.getRun(runs[0]!.runId));
      expect(row?.runId).toBe(runs[0]!.runId);
      expect(row?.status).toBe("completed");
      const checkpoint = await Effect.runPromise(store.latestCheckpoint(runs[0]!.runId));
      expect(checkpoint).toBeDefined();
      expect(existsSync(join(dir, "runs.db"))).toBe(false);
      expect(readdirSync(defaultBase)).toEqual([]);
    } finally {
      await agent.dispose();
    }
  });

  it("runStream() persists into the supplied store and creates no runs.db", async () => {
    const store = makeInMemoryRunStore();
    const agent = await agentWith({ dir, store });
    try {
      for await (const _event of agent.runStream("compute the answer")) void _event;
      const rows = await Effect.runPromise(store.listRuns());
      expect(rows.length).toBe(1);
      expect((await agent.listRuns()).map((r) => r.runId)).toEqual(rows.map((r) => r.runId));
      expect(existsSync(join(dir, "runs.db"))).toBe(false);
    } finally {
      await agent.dispose();
    }
  });

  it("with `store` alone (no dir) touches neither the default runs dir nor disk", async () => {
    const store = makeInMemoryRunStore();
    const agent = await agentWith({ store });
    try {
      await agent.run("compute the answer");
      for await (const _event of agent.runStream("again")) void _event;
      expect((await Effect.runPromise(store.listRuns())).length).toBe(2);
      expect(readdirSync(defaultBase)).toEqual([]);
      expect(agent.getDurableInfo()?.store).toBe(store);
    } finally {
      await agent.dispose();
    }
  });

  it("toConfig() omits the live store", async () => {
    const builder = ReactiveAgents.create().withName("cfg").withTestScenario([{ text: "x" }]).withDurableRuns({ dir, store: makeInMemoryRunStore() });
    const config = builder.toConfig();
    expect(config.durableRuns).toEqual({ dir });
  });
});

describe("withDurableRuns signatures without a store", () => {
  it("{ dir } still persists to <dir>/runs.db", async () => {
    const agent = await agentWith({ dir });
    try {
      await agent.run("compute the answer");
      expect((await agent.listRuns()).length).toBe(1);
      expect(existsSync(join(dir, "runs.db"))).toBe(true);
      expect(agent.getDurableInfo()).toEqual({ dbPath: join(dir, "runs.db"), agentId: expect.any(String) });
    } finally {
      await agent.dispose();
    }
  });

  it("{ checkpointEvery } and no-arg still build", async () => {
    const a = await agentWith({ dir, checkpointEvery: 2 });
    const b = await agentWith(undefined);
    await a.dispose();
    await b.dispose();
  });
});

describe("withDurableRuns store validation", () => {
  it("rejects a store missing RunStore methods with a clear error", () => {
    const partial: unknown = { getRun: () => Effect.succeed(undefined) };
    expect(() =>
      ReactiveAgents.create().withDurableRuns({ store: partial as RunStore }),
    ).toThrow(/withDurableRuns\(\): `store` must be a RunStore; missing method\(s\) `createRun`/);
  });

  it("rejects a non-object store", () => {
    expect(() =>
      // @ts-expect-error a string is not a RunStore
      ReactiveAgents.create().withDurableRuns({ store: "nope" }),
    ).toThrow(/`store` must be a RunStore/);
  });
});
