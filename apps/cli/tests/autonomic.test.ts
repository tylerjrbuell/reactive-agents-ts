import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DURABLE_WAIT_STATUSES,
  RunStoreLive,
  RunStoreService,
  STIMULUS_OUTCOMES,
} from "@reactive-agents/runtime";
import { runAutonomic } from "../src/commands/autonomic.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-autonomic-cli-"));
  tempDirs.push(dir);
  return dir;
}

async function captureAutonomic(args: string[]): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | string | undefined;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const prev = process.exitCode;
  process.exitCode = 0;

  const logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.map(String).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err.push(parts.map(String).join(" "));
  });

  try {
    await runAutonomic(args);
    return {
      stdout: out.join("\n"),
      stderr: err.join("\n"),
      exitCode: process.exitCode,
    };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prev ?? 0;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("rax autonomic", () => {
  test("trigger-options --json matches shipped runtime outcomes and wait statuses", async () => {
    const res = await captureAutonomic(["trigger-options", "--json"]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      stimulusOutcomes: string[];
      durableWaitStatuses: string[];
      combinators: Array<{ name: string }>;
    };
    expect(parsed.stimulusOutcomes).toEqual([...STIMULUS_OUTCOMES]);
    expect(parsed.durableWaitStatuses).toEqual([...DURABLE_WAIT_STATUSES]);
    expect(parsed.combinators.map((c) => c.name)).toEqual([
      "dedupe",
      "debounce",
      "edgeTrigger",
      "quietHours",
    ]);
  });

  test("create writes validated trigger definition and list reports it", async () => {
    const dir = makeTempDir();
    const res = await captureAutonomic([
      "create",
      "pr-review",
      "--dir",
      dir,
      "--event",
      "github.pr.opened",
      "--agent",
      "reviewer",
      "--dedupe-ttl",
      "10m",
      "--debounce",
      "30s",
      "--cooldown",
      "5m",
      "--quiet-start",
      "22:00",
      "--quiet-end",
      "07:00",
      "--quiet-policy",
      "defer",
      "--json",
    ]);

    expect(res.exitCode).toBe(0);
    const created = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      triggerPath: string;
      definition: { ruleId: string; ruleConfig: { dedupe: { ttlMs: number }; debounce: { windowMs: number } } };
    };
    expect(created.ok).toBe(true);
    expect(created.mode).toBe("created");
    expect(existsSync(created.triggerPath)).toBe(true);
    expect(created.definition.ruleConfig.dedupe.ttlMs).toBe(600_000);
    expect(created.definition.ruleConfig.debounce.windowMs).toBe(30_000);

    // Add an invalid definition to confirm list surfaces validation errors
    writeFileSync(join(dir, "bad.trigger.json"), JSON.stringify({ schemaVersion: 1, ruleId: "bad" }));

    const listRes = await captureAutonomic(["list", "--dir", dir, "--json"]);
    expect(listRes.exitCode).toBe(0);
    const listed = JSON.parse(listRes.stdout) as {
      triggers: Array<{ ruleId?: string; valid: boolean; event?: string }>;
    };
    expect(listed.triggers).toHaveLength(2);
    const good = listed.triggers.find((t) => t.ruleId === "pr-review");
    const bad = listed.triggers.find((t) => !t.valid);
    expect(good?.valid).toBe(true);
    expect(good?.event).toBe("github.pr.opened");
    expect(bad).toBeDefined();
  });

  test("create fails closed on invalid duration without writing file", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "bad.trigger.json");
    const res = await captureAutonomic([
      "create",
      "bad",
      "--out",
      outPath,
      "--dedupe-ttl",
      "not-a-duration",
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    expect(existsSync(outPath)).toBe(false);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
  });

  test("create --propose opens a DecisionGate without writing trigger file", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "proposed.trigger.json");
    const dbPath = join(dir, "runs.db");

    const res = await captureAutonomic([
      "create",
      "nightly-audit",
      "--out",
      outPath,
      "--event",
      "schedule.daily",
      "--dedupe-ttl",
      "1h",
      "--propose",
      "--by",
      "alice",
      "--db",
      dbPath,
      "--json",
    ]);

    expect(res.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(false);
    expect(existsSync(dbPath)).toBe(true);

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      gateId: string;
      workItemId: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("proposed");

    const gate = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.getDecisionGate(parsed.gateId);
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    expect(gate?.status).toBe("pending");
    expect(gate?.kind).toBe("approval");
  });

  test("runs inspects StimulusEvaluated facts and DurableWait rows with filters", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "runs.db");
    const now = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.recordStimulusEvaluated({
          evaluationId: "ev-a",
          ruleId: "pr-review",
          entityKey: "repo/pr#1",
          stateHash: "h1",
          outcome: "fired",
          reason: "matched",
          timestamp: now - 1000,
        });
        yield* store.recordStimulusEvaluated({
          evaluationId: "ev-b",
          ruleId: "pr-review",
          entityKey: "repo/pr#1",
          stateHash: "h1",
          outcome: "deduped",
          reason: "ttl active",
          timestamp: now - 500,
        });
        yield* store.createOrGetDurableWait({
          waitId: "wait-1",
          dedupKey: "dk-1",
          eventName: "ci.completed",
          deadlineAt: now + 60_000,
          createdAt: now - 200,
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    const res = await captureAutonomic([
      "runs",
      "--rule",
      "pr-review",
      "--outcome",
      "fired",
      "--wait-status",
      "pending",
      "--db",
      dbPath,
      "--json",
    ]);

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      outcomeCounts: Record<string, number>;
      waitStatusCounts: Record<string, number>;
      evaluations: Array<{ evaluationId: string }>;
      waits: Array<{ waitId: string }>;
    };
    expect(parsed.evaluations).toHaveLength(1);
    expect(parsed.evaluations[0]?.evaluationId).toBe("ev-a");
    expect(parsed.outcomeCounts.fired).toBe(1);
    expect(parsed.waits).toHaveLength(1);
    expect(parsed.waits[0]?.waitId).toBe("wait-1");
    expect(parsed.waitStatusCounts.pending).toBe(1);
  });
});
