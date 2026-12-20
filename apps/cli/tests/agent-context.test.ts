import { describe, expect, spyOn, test } from "bun:test";
import {
  DECISION_GATE_STATUSES,
  DURABLE_WAIT_STATUSES,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
} from "@reactive-agents/runtime";
import {
  AGENT_CONTEXT_SCHEMA_VERSION,
  buildAgentContext,
  runAgentContext,
} from "../src/commands/agent-context.js";

async function capture(args: string[]): Promise<{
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
    await runAgentContext(args);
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

describe("rax agent-context", () => {
  test("buildAgentContext exposes runtime enum parity and core orchestration commands", () => {
    const ctx = buildAgentContext();
    expect(ctx.schemaVersion).toBe(AGENT_CONTEXT_SCHEMA_VERSION);
    expect(ctx.cli).toBe("rax");
    expect(ctx.enums.workItemStatuses).toEqual(WORK_ITEM_STATUSES);
    expect(ctx.enums.decisionGateStatuses).toEqual(DECISION_GATE_STATUSES);
    expect(ctx.enums.stimulusOutcomes).toEqual(STIMULUS_OUTCOMES);
    expect(ctx.enums.durableWaitStatuses).toEqual(DURABLE_WAIT_STATUSES);

    const names = ctx.commands.map((cmd) => cmd.name);
    expect(names).toContain("agent-context");
    expect(names).toContain("bot");
    expect(names).toContain("autonomic");
    expect(names).toContain("trigger");
  });

  test("--json prints machine-readable schema without internal dev CLI names", async () => {
    const result = await capture(["--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("bun run repo");
    expect(result.stdout).not.toContain("tools/repo");

    const parsed = JSON.parse(result.stdout) as {
      schemaVersion: number;
      cli: string;
      commands: Array<{ name: string; subcommands: Array<{ name: string }> }>;
    };
    expect(parsed.schemaVersion).toBe(AGENT_CONTEXT_SCHEMA_VERSION);
    expect(parsed.cli).toBe("rax");
    const bot = parsed.commands.find((cmd) => cmd.name === "bot");
    expect(bot?.subcommands.map((s) => s.name)).toContain("create");
    expect(bot?.subcommands.map((s) => s.name)).toContain("item add");
    expect(bot?.subcommands.map((s) => s.name)).toContain("item set");
    expect(bot?.subcommands.map((s) => s.name)).toContain("item done");
  });

  test("--command filters to a single command", async () => {
    const result = await capture(["--command", "autonomic", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { commands: Array<{ name: string }> };
    expect(parsed.commands).toHaveLength(1);
    expect(parsed.commands[0]?.name).toBe("autonomic");
  });

  test("--command fails closed on unknown command", async () => {
    const result = await capture(["--command", "does-not-exist", "--json"]);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("does-not-exist");
  });

  test("default text mode renders crisp summary table", async () => {
    const result = await capture([]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("rax Agent Context");
    expect(result.stdout).toContain("autonomic");
    expect(result.stdout).toContain("bot");
  });
});
