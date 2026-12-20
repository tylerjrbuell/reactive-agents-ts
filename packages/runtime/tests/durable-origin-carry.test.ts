// Run: bun test packages/runtime/tests/durable-origin-carry.test.ts --timeout 20000
//
// Pins origin forwarding through the durable run path:
//  - `run(input, { origin: "gateway" })` with durableRuns enabled stamps
//    `run-started.origin === "gateway"` (matching the non-durable path).
//  - `run(input)` with omitted origin and durableRuns enabled keeps `"user"`.
//
// RED-ON-CUT:
//  - drop `...originCarry(options?.origin)` in reactive-agent.ts -> gateway case fails.
//  - drop `...originCarry(params.origin)` in agent/run-durable.ts -> gateway case fails.
import { describe, it, expect } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrace, type TraceEvent } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src/builder.js";

async function readEvents(dir: string): Promise<TraceEvent[]> {
  const out: TraceEvent[] = [];
  for (const name of await readdir(dir)) {
    if (name.endsWith(".jsonl")) out.push(...(await loadTrace(join(dir, name))).events);
  }
  return out;
}

async function runAndReadOrigin(opts: { durable: boolean; origin?: "gateway" }) {
  const root = await mkdtemp(join(tmpdir(), "ra-durable-origin-"));
  const traceDir = join(root, "traces");
  const durableDir = join(root, "durable");
  try {
    let builder = ReactiveAgents.create()
      .withName("durable-origin-pin")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }] as never)
      .withTools({ builtins: [], adaptive: false } as never)
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withObservability({ tracing: { dir: traceDir } });
    if (opts.durable) {
      builder = builder.withDurableRuns({ dir: durableDir });
    }
    const agent = await builder.build();
    await agent.run("hello", opts.origin ? { origin: opts.origin } : undefined);
    await agent.dispose();
    const started = (await readEvents(traceDir)).find((e) => e.kind === "run-started");
    return started?.kind === "run-started" ? started.origin : undefined;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("durable run origin forwarding", () => {
  it("stamps origin='gateway' when durableRuns is enabled (matches non-durable)", async () => {
    const nonDurableOrigin = await runAndReadOrigin({ durable: false, origin: "gateway" });
    const durableOrigin = await runAndReadOrigin({ durable: true, origin: "gateway" });
    expect(nonDurableOrigin).toBe("gateway");
    expect(durableOrigin).toBe("gateway");
  }, 20000);

  it("defaults origin to 'user' when omitted and durableRuns is enabled", async () => {
    const origin = await runAndReadOrigin({ durable: true });
    expect(origin).toBe("user");
  }, 20000);
});
