// `rax run --events jsonl` carries the run's one root `RunCostFinalized` line
// (issue #526). The framework publishes it on the agent event bus, after the
// background debrief call, so it can arrive after `StreamCompleted`; the CLI
// subscribes before the run and waits for it before it disposes the agent.
// Real child `rax` processes on the keyless test provider.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const CHILD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;

let scratch = "";
let normalAgent = "";
let budgetAgent = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rax-events-cost-"));
  const pricing = { "test-model": { input: 1_000_000, output: 1_000_000 } };
  normalAgent = join(scratch, "normal.config.json");
  writeFileSync(
    normalAgent,
    JSON.stringify({ name: "cost-normal", provider: "test", model: "test-model", pricingRegistry: pricing }),
  );
  // A strict cost ceiling far below one priced call: the run is refused.
  budgetAgent = join(scratch, "budget.config.json");
  writeFileSync(
    budgetAgent,
    JSON.stringify({
      name: "cost-budget",
      provider: "test",
      model: "test-model",
      pricingRegistry: pricing,
      budget: { costLimit: 0.0001, strict: true },
    }),
  );
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function runEvents(agentFile: string): Promise<{ code: number; lines: Array<Record<string, unknown>>; err: string }> {
  const proc = Bun.spawn(["bun", CLI_ENTRY, "run", "--agent", agentFile, "What is 2+2?", "--events", "jsonl"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_TIMEOUT_MS,
    env: { ...process.env, HOME: scratch, NO_COLOR: "1" },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // Every stdout line must be one JSON object; a stray line throws here.
  const lines = out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { code, lines, err };
}

const costLines = (lines: Array<Record<string, unknown>>) => lines.filter((l) => l["_tag"] === "RunCostFinalized");

describe("rax run --events jsonl: RunCostFinalized", () => {
  it("a normal run writes the root RunCostFinalized line", async () => {
    const r = await runEvents(normalAgent);
    expect(r.code).toBe(0);
    const cost = costLines(r.lines);
    expect(cost).toHaveLength(1);
    expect(typeof cost[0]?.["totalCostUsd"]).toBe("number");
    expect(typeof cost[0]?.["costComplete"]).toBe("boolean");
    expect(cost[0]?.["runId"]).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  it("a strict-budget-refused run still writes it", async () => {
    const r = await runEvents(budgetAgent);
    const cost = costLines(r.lines);
    expect(r.code).toBe(1);
    expect(cost).toHaveLength(1);
    expect(typeof cost[0]?.["totalCostUsd"]).toBe("number");
    expect(typeof cost[0]?.["costComplete"]).toBe("boolean");
  }, TEST_TIMEOUT_MS);

  it("a strict-budget-refused run ends budget_exceeded, not max_iterations (#527)", async () => {
    const r = await runEvents(budgetAgent);
    const done = r.lines.find((l) => l["_tag"] === "StreamCompleted");
    expect(done).toBeDefined();
    expect(done?.["terminatedBy"]).toBe("budget_exceeded");
    const receipt = done?.["receipt"] as Record<string, unknown> | undefined;
    expect(receipt?.["terminatedBy"]).toBe("budget_exceeded");
    const verdict = r.lines.find((l) => l["_tag"] === "LedgerEntry" && (l["entry"] as Record<string, unknown>)["kind"] === "verdict");
    expect((verdict?.["entry"] as Record<string, unknown> | undefined)?.["terminatedBy"]).toBe("budget_exceeded");
  }, TEST_TIMEOUT_MS);
});
