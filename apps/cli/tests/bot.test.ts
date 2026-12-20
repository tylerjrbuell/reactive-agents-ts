import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOT_HOME_SCHEMA_VERSION,
  RunStoreLive,
  RunStoreService,
} from "@reactive-agents/runtime";
import { runBot } from "../src/commands/bot.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-bot-cli-"));
  tempDirs.push(dir);
  return dir;
}

function makeTempDb(name: string = "runs.db"): string {
  return join(makeTempDir(), name);
}

async function captureRunBot(args: string[]): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | string | undefined;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const prevExitCode = process.exitCode;
  process.exitCode = 0;

  const logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.map(String).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err.push(parts.map(String).join(" "));
  });

  try {
    await runBot(args);
    return {
      stdout: out.join("\n"),
      stderr: err.join("\n"),
      exitCode: process.exitCode,
    };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExitCode ?? 0;
  }
}

async function seedLedger(dbPath: string): Promise<void> {
  const now = 1_750_000_000_000;
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      yield* store.createWorkItem({
        workItemId: "wi-1",
        agentId: "bot-alpha",
        title: "Review PR #42",
        description: "Check tests and changelog",
        status: "needs_you",
        runId: "run-1",
        timestamp: now,
      });
      yield* store.createWorkItem({
        workItemId: "wi-2",
        agentId: "bot-beta",
        title: "Nightly summary",
        status: "in_progress",
        timestamp: now + 1000,
      });
      yield* store.openDecisionGate({
        gateId: "gate-1",
        workItemId: "wi-1",
        kind: "approval",
        prompt: "Approve deployment?",
        timestamp: now + 500,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-1",
        ruleId: "rule-pr",
        entityKey: "repo/pr#42",
        stateHash: "hash-1",
        outcome: "fired",
        reason: "passed gates",
        workItemId: "wi-1",
        timestamp: now + 200,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-2",
        ruleId: "rule-pr",
        entityKey: "repo/pr#42",
        stateHash: "hash-1",
        outcome: "deduped",
        reason: "duplicate ttl",
        workItemId: "wi-1",
        timestamp: now + 400,
      });
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("rax bot --help", () => {
  test("prints root and subcommand help without touching any DB or file", async () => {
    const root = await captureRunBot(["--help"]);
    expect(root.exitCode).toBe(0);
    expect(root.stdout).toContain("Usage: rax bot");
    expect(root.stdout).toContain("Example:");
    expect(root.stderr).toBe("");

    for (const [sub, expected] of [
      ["inbox", "Usage: rax bot inbox"],
      ["show", "Usage: rax bot show"],
      ["answer", "Usage: rax bot answer"],
      ["validate", "Usage: rax bot validate"],
    ] as const) {
      const res = await captureRunBot([sub, "-h"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(expected);
      expect(res.stdout).toContain("Example:");
      expect(res.stderr).toBe("");
    }
  });

  test("rejects unknown subcommand cleanly", async () => {
    const res = await captureRunBot(["bogus"]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Unknown bot subcommand");
  });
});

describe("rax bot inbox", () => {
  test("renders empty RunStore in human and JSON modes", async () => {
    const dbPath = makeTempDb();
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* RunStoreService;
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    const human = await captureRunBot(["inbox", "--db", dbPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Bot Inbox");
    expect(human.stdout).toContain("(none)");

    const jsonRes = await captureRunBot(["inbox", "--db", dbPath, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      workItems: unknown[];
      decisionGates: unknown[];
      stimuli: unknown[];
    };
    expect(parsed.workItems).toEqual([]);
    expect(parsed.decisionGates).toEqual([]);
    expect(parsed.stimuli).toEqual([]);
  });

  test("lists seeded facts and applies --agent, --status, --gate-status, --outcome, and --limit filters", async () => {
    const dbPath = makeTempDb();
    await seedLedger(dbPath);

    const allHuman = await captureRunBot(["inbox", "--db", dbPath]);
    expect(allHuman.exitCode).toBe(0);
    expect(allHuman.stdout).toContain("wi-1");
    expect(allHuman.stdout).toContain("wi-2");
    expect(allHuman.stdout).toContain("gate-1");
    expect(allHuman.stdout).toContain("rule-pr");

    const filtered = await captureRunBot([
      "inbox",
      "--db",
      dbPath,
      "--agent",
      "bot-alpha",
      "--status",
      "needs_you",
      "--gate-status",
      "pending",
      "--outcome",
      "deduped",
      "--limit",
      "1",
      "--json",
    ]);
    expect(filtered.exitCode).toBe(0);
    const parsed = JSON.parse(filtered.stdout) as {
      limit: number;
      workItems: Array<{ workItemId: string }>;
      decisionGates: Array<{ gateId: string }>;
      stimuli: Array<{ evaluationId: string; outcome: string }>;
    };
    expect(parsed.limit).toBe(1);
    expect(parsed.workItems.map((w) => w.workItemId)).toEqual(["wi-1"]);
    expect(parsed.decisionGates.map((g) => g.gateId)).toEqual(["gate-1"]);
    expect(parsed.stimuli.map((s) => s.evaluationId)).toEqual(["ev-2"]);
    expect(parsed.stimuli[0]?.outcome).toBe("deduped");
  });

  test("rejects invalid filter values and missing --db", async () => {
    const badStatus = await captureRunBot(["inbox", "--status", "nope"]);
    expect(badStatus.exitCode).toBe(1);
    expect(badStatus.stderr).toContain("Invalid --status");

    const badGateStatus = await captureRunBot(["inbox", "--gate-status", "nope"]);
    expect(badGateStatus.exitCode).toBe(1);
    expect(badGateStatus.stderr).toContain("Invalid --gate-status");

    const badOutcome = await captureRunBot(["inbox", "--outcome", "nope"]);
    expect(badOutcome.exitCode).toBe(1);
    expect(badOutcome.stderr).toContain("Invalid --outcome");

    const badLimit = await captureRunBot(["inbox", "--limit", "0"]);
    expect(badLimit.exitCode).toBe(1);
    expect(badLimit.stderr).toContain("Invalid --limit");

    const missingDb = await captureRunBot(["inbox", "--db", "/tmp/nonexistent-rax-bot-db-12345.db"]);
    expect(missingDb.exitCode).toBe(1);
    expect(missingDb.stderr).toContain("RunStore database not found");
  });
});

describe("rax bot show", () => {
  test("displays work item with transitions, gates, and stimuli in human and JSON modes", async () => {
    const dbPath = makeTempDb();
    await seedLedger(dbPath);

    const human = await captureRunBot(["show", "wi-1", "--db", dbPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Review PR #42");
    expect(human.stdout).toContain("Transitions");
    expect(human.stdout).toContain("gate-1");
    expect(human.stdout).toContain("rule-pr");

    const jsonRes = await captureRunBot(["show", "wi-1", "--db", dbPath, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      workItem: { workItemId: string };
      transitions: unknown[];
      gates: Array<{ gateId: string }>;
      stimuli: Array<{ evaluationId: string }>;
    };
    expect(parsed.workItem.workItemId).toBe("wi-1");
    expect(parsed.transitions.length).toBeGreaterThanOrEqual(1);
    expect(parsed.gates.map((g) => g.gateId)).toEqual(["gate-1"]);
    expect(parsed.stimuli.map((s) => s.evaluationId)).toEqual(["ev-1", "ev-2"]);
  });

  test("reports not found and missing id cleanly", async () => {
    const dbPath = makeTempDb();
    await seedLedger(dbPath);

    const missingId = await captureRunBot(["show", "--db", dbPath]);
    expect(missingId.exitCode).toBe(1);
    expect(missingId.stderr).toContain("show requires a <workItemId>");

    const notFound = await captureRunBot(["show", "wi-missing", "--db", dbPath]);
    expect(notFound.exitCode).toBe(1);
    expect(notFound.stderr).toContain("WorkItem not found: wi-missing");

    const notFoundJson = await captureRunBot(["show", "wi-missing", "--db", dbPath, "--json"]);
    expect(notFoundJson.exitCode).toBe(1);
    expect(JSON.parse(notFoundJson.stdout)).toMatchObject({ ok: false, workItemId: "wi-missing" });
  });
});

describe("rax bot answer", () => {
  test("approves a pending gate, replays idempotently, and rejects conflicting decisions", async () => {
    const dbPath = makeTempDb();
    await seedLedger(dbPath);

    const first = await captureRunBot([
      "answer",
      "gate-1",
      "--decision",
      "approved",
      "--by",
      "alice",
      "--note",
      "ship it",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(first.exitCode).toBe(0);
    const firstParsed = JSON.parse(first.stdout) as {
      ok: boolean;
      idempotent: boolean;
      gate: { status: string; decision: string; decidedBy: string; reason: string };
    };
    expect(firstParsed.ok).toBe(true);
    expect(firstParsed.idempotent).toBe(false);
    expect(firstParsed.gate.status).toBe("answered");
    expect(firstParsed.gate.decision).toBe("approved");
    expect(firstParsed.gate.decidedBy).toBe("alice");
    expect(firstParsed.gate.reason).toBe("ship it");

    const replay = await captureRunBot([
      "answer",
      "gate-1",
      "--decision",
      "approved",
      "--db",
      dbPath,
    ]);
    expect(replay.exitCode).toBe(0);
    expect(replay.stdout).toContain("idempotent");

    const conflict = await captureRunBot([
      "answer",
      "gate-1",
      "--decision",
      "denied",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(conflict.exitCode).toBe(1);
    expect(JSON.parse(conflict.stdout)).toMatchObject({
      ok: false,
      tag: "DecisionGateConflictError",
    });
  });

  test("supports freeform --answer and validates required flags and missing gate", async () => {
    const dbPath = makeTempDb();
    await seedLedger(dbPath);

    const freeform = await captureRunBot([
      "answer",
      "gate-1",
      "--answer",
      "proceed after CI",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(freeform.exitCode).toBe(0);
    const parsed = JSON.parse(freeform.stdout) as { gate: { answer: string } };
    expect(parsed.gate.answer).toBe("proceed after CI");

    const missingChoice = await captureRunBot(["answer", "gate-1", "--db", dbPath]);
    expect(missingChoice.exitCode).toBe(1);
    expect(missingChoice.stderr).toContain("at least one of --decision");

    const badDecision = await captureRunBot(["answer", "gate-1", "--decision", "maybe", "--db", dbPath]);
    expect(badDecision.exitCode).toBe(1);
    expect(badDecision.stderr).toContain("Invalid --decision");

    const missingGate = await captureRunBot([
      "answer",
      "gate-unknown",
      "--decision",
      "approved",
      "--db",
      dbPath,
    ]);
    expect(missingGate.exitCode).toBe(1);
    expect(missingGate.stderr).toContain("DecisionGate not found: gate-unknown");
  });
});

describe("rax bot validate", () => {
  test("validates a valid BotHome manifest in human and JSON modes", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "bot-home.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: BOT_HOME_SCHEMA_VERSION,
        id: "bot-ops-1",
        name: "Ops Bot",
        autonomy: {
          tools: {
            allow: ["read_file"],
            deny: ["shell_*"],
          },
          quietHours: {
            enabled: true,
            start: "22:00",
            end: "07:00",
            timezone: "UTC",
            policy: "defer",
          },
        },
      }),
      "utf8",
    );

    const human = await captureRunBot(["validate", manifestPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("BotHome manifest valid: bot-ops-1");
    expect(human.stdout).toContain("Ops Bot");
    expect(human.stdout).toContain("22:00-07:00 UTC");

    const jsonRes = await captureRunBot(["validate", manifestPath, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      id: string;
      name: string;
      defaultAction: string;
      toolRuleCount: number;
      triageEnabled: boolean;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.id).toBe("bot-ops-1");
    expect(parsed.name).toBe("Ops Bot");
    expect(parsed.defaultAction).toBe("deny");
    expect(parsed.toolRuleCount).toBe(2);
    expect(parsed.triageEnabled).toBe(false);
  });

  test("reports compile errors, invalid JSON, and missing files without throwing", async () => {
    const dir = makeTempDir();

    const missing = await captureRunBot(["validate", join(dir, "missing.json")]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("Manifest file not found");

    const badJsonPath = join(dir, "bad.json");
    writeFileSync(badJsonPath, "{broken", "utf8");
    const badJson = await captureRunBot(["validate", badJsonPath]);
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain("Invalid JSON in manifest");

    const invalidManifestPath = join(dir, "invalid.json");
    writeFileSync(
      invalidManifestPath,
      JSON.stringify({
        schemaVersion: 999,
        id: "bot-bad",
        name: "Bad Bot",
        autonomy: {},
      }),
      "utf8",
    );
    const invalid = await captureRunBot(["validate", invalidManifestPath, "--json"]);
    expect(invalid.exitCode).toBe(1);
    const parsed = JSON.parse(invalid.stdout) as { ok: boolean; reason: string; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe("invalid-manifest");
    expect(parsed.error).toContain("invalid-manifest:");
  });
});
