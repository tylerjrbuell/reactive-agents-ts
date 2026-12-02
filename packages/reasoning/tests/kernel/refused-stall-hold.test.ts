// Run: bun test packages/reasoning/tests/kernel/refused-stall-hold.test.ts --timeout 20000
//
// A harness refusal is not a model stall. Guard no-harm audit 2026-12-02
// (wiki/Research/Harness-Reports/2026-12-02-guard-no-harm-audit.md, capable
// tier, run 01M8TDZ0EZ5GWDAGN663K1BEPE): `repetition_guard` refused two new
// per-coin searches ("its last 2 results added no new information"), the stall
// counter took both refused iterations as model stalls, and the exit gate
// handed the run off with 8 iterations left and the owed write untried.
//
// Rule: an iteration whose non-meta calls a guard all refused with no data
// HOLDS the stall count, as a meta-only iteration already does
// (`isRefusedOnlyPass`, assessment/guard-adapters.ts, fed by
// `guardRefusedCalls`, loop/iterate-refusal-refund-seam.ts). The refusing
// guard's rule is unchanged: the calls are still refused.
//
// The think pass charges the stall count for the calls it queues before any
// guard sees them, so the refused act pass takes that charge back
// (`nextStalledCount` `refusedOnly`): the iteration nets zero.
//
// RED-ON-CUT (2026-12-02, shown then restored): drop the `refusedOnly`
// branch in `nextStalledCount`: the run pin fails (stall_deliverable fires on
// the refused iterations) and the counter unit pin fails.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { toTraceEvent, type TraceEvent } from "@reactive-agents/trace";
import { succeedingToolLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { isRefusedOnlyPass, nextStalledCount } from "../../src/kernel/assessment/guard-adapters.js";
import type { KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";

const LOOKUP = { name: "lookup", description: "look up a coin", parameters: [{ name: "q", type: "string", required: true }] };
const SCHEMAS = [
  LOOKUP,
  {
    name: "todo",
    description: "checklist",
    parameters: [
      { name: "action", type: "string", required: true },
      { name: "items", type: "array", required: false },
      { name: "id", type: "number", required: false },
    ],
  },
];

// Unique ~700-token thoughts keep the token-delta and repeated-thought guards quiet.
let padN = 0;
const pad = (): string => {
  padN += 1;
  return Array.from({ length: 450 }, (_, i) => `r${padN}x${i}`).join(" ");
};
const call = (name: string, args: Record<string, unknown>) => ({ text: pad(), toolCall: { name, args } });
const FINAL_TEXT = "BTC trades near $60,000; ETH and XRP followed the same weekly trend.";

const input: KernelInput = {
  task: "Look up BTC, ETH, XRP and XLM, track your steps, and report each coin's trend.",
  availableToolSchemas: SCHEMAS,
  metaTools: { todo: true },
  contextProfile: { tier: "local" },
} as KernelInput;

const opts: KernelRunOptions = {
  maxIterations: 14,
  strategy: "reactive",
  kernelType: "react",
  taskId: "refused-stall-hold",
  modelId: "llama3.2:3b",
};

async function run(turns: Parameters<typeof TestLLMServiceLayer>[0]) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
      const pass = yield* runPass(reactKernel, input, opts);
      const raw = yield* Ref.get(events);
      const trace = raw.flatMap((e, i): TraceEvent[] => {
        const t = toTraceEvent(e, i);
        return t ? [t] : [];
      });
      return { state: pass.state, trace };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestLLMServiceLayer(turns),
          // Every lookup returns the same page: the yield rule sees no new information.
          succeedingToolLayer({ page: "Bitcoin market overview: BTC near $60,000." }, LOOKUP.parameters),
          EventBusLive,
        ),
      ),
    ),
  );
}

const guardFires = (trace: readonly TraceEvent[], guard: string) =>
  trace.flatMap((e) => (e.kind === "guard-fired" && e.guard === guard ? [e] : []));

describe("a guard-refused iteration holds the stall count", () => {
  it("two iterations of refused lookups, then a todo call: the stall exit never fires and the model answers", async () => {
    const { state, trace } = await run([
      call("lookup", { q: "BTC price" }),
      call("lookup", { q: "BTC trend" }),
      call("lookup", { q: "ETH price trend" }),
      call("lookup", { q: "XRP XLM price trend" }),
      call("todo", { action: "add", items: ["look up coins", "report"] }),
      { text: FINAL_TEXT },
    ]);
    expect(guardFires(trace, "stall_deliverable")).toEqual([]);
    // The refusing guard's rule is unchanged: both new lookups were refused.
    expect(guardFires(trace, "repetition_guard").filter((e) => e.outcome === "block")).toHaveLength(2);
    expect(state.status).toBe("done");
    expect(state.output ?? "").toContain("BTC trades near $60,000");
  });

  it("isRefusedOnlyPass: refused non-meta calls with only meta calls beside them hold; any call that ran does not", () => {
    expect(isRefusedOnlyPass(["lookup", "lookup"], ["lookup", "lookup"])).toBe(true);
    expect(isRefusedOnlyPass(["lookup", "todo"], ["lookup"])).toBe(true);
    expect(isRefusedOnlyPass(["lookup", "lookup"], ["lookup"])).toBe(false); // one lookup ran
    expect(isRefusedOnlyPass(["lookup", "search"], ["lookup"])).toBe(false);
    expect(isRefusedOnlyPass(["lookup"], [])).toBe(false); // nothing refused: the ordinary rule
    expect(isRefusedOnlyPass([], [])).toBe(false);
  });

  it("nextStalledCount: a refused-only act pass takes back its think pass's charge; progress still resets first", () => {
    // think pass queued a lookup: 1 -> 2; its act pass was refused: back to 1.
    expect(nextStalledCount(nextStalledCount(1, 0, false, undefined), 0, false, undefined, false, true)).toBe(1);
    expect(nextStalledCount(0, 0, false, undefined, false, true)).toBe(0); // floor
    expect(nextStalledCount(3, 1, false, undefined, false, true)).toBe(0); // a new artifact resets
    expect(nextStalledCount(1, 0, false, undefined, false, false)).toBe(2); // not refused: the ordinary charge
  });
});
