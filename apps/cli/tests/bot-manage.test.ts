import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { runBot } from "../src/commands/bot.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-bot-manage-"));
  tempDirs.push(dir);
  return dir;
}

async function captureBot(args: string[]): Promise<{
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
    await runBot(args);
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

describe("rax bot create & list", () => {
  test("create writes a validated BotHome manifest and outputs --json", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "triage.bot.json");

    const res = await captureBot([
      "create",
      "triage",
      "--name",
      "Triage Bot",
      "--out",
      outPath,
      "--default-action",
      "deny",
      "--allow",
      "read_file,search",
      "--require-approval",
      "write_file",
      "--budget-daily",
      "5",
      "--quiet-start",
      "22:00",
      "--quiet-end",
      "07:00",
      "--quiet-policy",
      "defer",
      "--wake-mode",
      "event-driven",
      "--json",
    ]);

    expect(res.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(true);

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      id: string;
      toolRuleCount: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("created");
    expect(parsed.id).toBe("triage");
    expect(parsed.toolRuleCount).toBe(3);

    const onDisk = JSON.parse(readFileSync(outPath, "utf8")) as { id: string; name: string };
    expect(onDisk.id).toBe("triage");
    expect(onDisk.name).toBe("Triage Bot");
  });

  test("create fails closed on invalid/conflicting manifest without writing file", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "bad.bot.json");

    const res = await captureBot([
      "create",
      "bad",
      "--out",
      outPath,
      "--allow",
      "shell",
      "--deny",
      "shell",
      "--json",
    ]);

    expect(res.exitCode).toBe(1);
    expect(existsSync(outPath)).toBe(false);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; reason: string; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe("conflicting-rules");
  });

  test("create fails closed on negative budget without writing file", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "bad-budget.bot.json");

    const res = await captureBot([
      "create",
      "bad-budget",
      "--out",
      outPath,
      "--budget-daily",
      "-10",
      "--json",
    ]);

    expect(res.exitCode).toBe(1);
    expect(existsSync(outPath)).toBe(false);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; reason: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe("invalid-budget");
  });

  test("create --propose opens a pending DecisionGate instead of writing manifest", async () => {
    const dir = makeTempDir();
    const outPath = join(dir, "proposed.bot.json");
    const dbPath = join(dir, "runs.db");

    const res = await captureBot([
      "create",
      "watcher",
      "--out",
      outPath,
      "--allow",
      "read_file",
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
      workItemId: string;
      gateId: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("proposed");

    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const gate = yield* store.getDecisionGate(parsed.gateId);
        const item = yield* store.getWorkItem(parsed.workItemId);
        return { gate, item };
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    expect(stored.item?.status).toBe("needs_you");
    expect(stored.gate?.status).toBe("pending");
    expect(stored.gate?.kind).toBe("approval");
  });

  test("list reports valid and invalid manifests in directory", async () => {
    const dir = makeTempDir();
    await captureBot(["create", "alpha", "--dir", dir, "--allow", "search"]);
    writeFileSync(join(dir, "broken.bot.json"), JSON.stringify({ schemaVersion: 1, id: "broken" }));

    const res = await captureBot(["list", "--dir", dir, "--json"]);
    expect(res.exitCode).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      bots: Array<{ id?: string; valid: boolean; toolRuleCount?: number }>;
    };
    expect(parsed.bots).toHaveLength(2);
    const alpha = parsed.bots.find((b) => b.id === "alpha");
    const broken = parsed.bots.find((b) => !b.valid);
    expect(alpha?.valid).toBe(true);
    expect(alpha?.toolRuleCount).toBe(1);
    expect(broken).toBeDefined();
  });
});

describe("rax bot item add|set|done", () => {
  test("manages WorkItem lifecycle with expectedVersion optimistic concurrency", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "runs.db");

    const addRes = await captureBot([
      "item",
      "add",
      "--agent",
      "triage",
      "--title",
      "Investigate spike",
      "--id",
      "wi-100",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(addRes.exitCode).toBe(0);
    const added = JSON.parse(addRes.stdout) as {
      ok: boolean;
      workItem: { workItemId: string; status: string; version: number };
    };
    expect(added.ok).toBe(true);
    expect(added.workItem.workItemId).toBe("wi-100");
    expect(added.workItem.status).toBe("planned");
    expect(added.workItem.version).toBe(1);

    const setRes = await captureBot([
      "item",
      "set",
      "wi-100",
      "--expected-version",
      "1",
      "--status",
      "in_progress",
      "--reason",
      "started",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(setRes.exitCode).toBe(0);
    const updated = JSON.parse(setRes.stdout) as {
      ok: boolean;
      workItem: { status: string; version: number };
    };
    expect(updated.ok).toBe(true);
    expect(updated.workItem.status).toBe("in_progress");
    expect(updated.workItem.version).toBe(2);

    // Stale expectedVersion conflict fails closed
    const conflictRes = await captureBot([
      "item",
      "set",
      "wi-100",
      "--expected-version",
      "1",
      "--status",
      "waiting",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(conflictRes.exitCode).toBe(1);
    const conflict = JSON.parse(conflictRes.stdout) as {
      ok: boolean;
      tag: string;
      expectedVersion: number;
      actualVersion: number;
    };
    expect(conflict.ok).toBe(false);
    expect(conflict.tag).toBe("WorkItemVersionConflictError");
    expect(conflict.expectedVersion).toBe(1);
    expect(conflict.actualVersion).toBe(2);

    const doneRes = await captureBot([
      "item",
      "done",
      "wi-100",
      "--expected-version",
      "2",
      "--reason",
      "resolved",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(doneRes.exitCode).toBe(0);
    const done = JSON.parse(doneRes.stdout) as {
      ok: boolean;
      workItem: { status: string; version: number };
    };
    expect(done.ok).toBe(true);
    expect(done.workItem.status).toBe("done");
    expect(done.workItem.version).toBe(3);
  });

  test("item done fails closed on stale expectedVersion", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "runs.db");

    await captureBot([
      "item",
      "add",
      "--agent",
      "triage",
      "--title",
      "Fix flake",
      "--id",
      "wi-200",
      "--status",
      "in_progress",
      "--db",
      dbPath,
    ]);

    const res = await captureBot([
      "item",
      "done",
      "wi-200",
      "--expected-version",
      "99",
      "--db",
      dbPath,
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; tag: string; actualVersion: number };
    expect(parsed.ok).toBe(false);
    expect(parsed.tag).toBe("WorkItemVersionConflictError");
    expect(parsed.actualVersion).toBe(1);
  });
});
