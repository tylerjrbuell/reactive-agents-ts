// Run: bun test packages/reasoning/tests/kernel/seam-owed-tools.test.ts --timeout 20000
//
// One owed-tool set (comprehend/owed-tools.ts), read by the exit gate's open
// work and the tool surface alike. 2026-12-02 small-model report
// (wiki/Research/Harness-Reports/2026-12-02-small-model-regression.md):
//   R1 (C1) strict `discover` disclosure, a task naming a Notion page create:
//      the exit gate demanded `notion/notion-create-pages` while the surface
//      never shipped it (gemma4:e4b 4/6, gemini-3.1-flash-lite 3/3 refused
//      runs). Now the owed write ships (compact) in every disclosure mode, and
//      the gate never names a tool absent from the same turn's visible set.
//   R2 (C2) plan posture: the requested write is advisory (the recorded plan is
//      the deliverable), so the presented plan ends the run.
//   Fallback: an owed tool the last think call did not ship is advisory and
//   the trace says why (`open-work-advisory` guard event).
//
// RED-ON-CUT (2026-12-02, each shown then restored): the owed append in
// tool-surface.ts cut (`owedAdded` = []): R1 and the resolver pins fail; the
// essential owed set cut under "auto": the auto pin fails; the plan-posture
// branch of `requestedWriteAdvisory` cut: R2 and the plan unit pin fail; the
// unshipped branch cut: the fallback pin fails; the owed tools cut from
// `taskRelevantToolNames`: the discover-tools pin fails.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { EventBus, EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { LLMService, TestLLMService, TestLLMServiceLayer, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { currentDiscoveredToolsStore } from "@reactive-agents/tools";
import { fromDisclosureMode, resolveHarnessConfig } from "../../src/harness-config.js";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { resolveToolSurface, type ToolSurfaceInputs } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { owedToolNames, owedTools } from "../../src/kernel/capabilities/comprehend/owed-tools.js";
import { taskRelevantToolNames } from "../../src/kernel/capabilities/act/tool-capabilities.js";
import { OPEN_WORK_ADVISORY_GUARD, blockingWork, openWork } from "../../src/kernel/loop/open-work.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { OWED_TOOL_PINNED_GUARD } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelRunOptions, KernelState } from "../../src/kernel/state/kernel-state.js";

const TASK =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a notion page with the markdown report";
const COIN: ToolSchema = {
  name: "coin-quote",
  description: "Get current cryptocurrency prices.",
  parameters: [{ name: "coins", type: "array", description: "coin symbols", required: true }],
  mutatesExternalState: false,
  effect: "read",
} as ToolSchema;
const CREATE: ToolSchema = {
  name: "notion/notion-create-pages",
  description: "Create one or more Notion pages with properties and content.",
  parameters: [{ name: "pages", type: "array", description: "the pages to create", required: true }],
};
const SEARCH: ToolSchema = { name: "notion/notion-search", description: "Search the Notion workspace.", parameters: [] };
const MOVE: ToolSchema = { name: "notion/notion-move-pages", description: "Move Notion pages.", parameters: [] };
const DISCOVER: ToolSchema = { name: "discover-tools", description: "List callable tools", parameters: [] };
const FINAL: ToolSchema = { name: "final-answer", description: "final", parameters: [] };
const ANSWER = "## Crypto report\n\n| Coin | Price |\n|---|---|\n| BTC | $59,755 |\n\nBTC rallied 3% in 24h.";

const backticked = (s: string): readonly string[] => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

describe("owed-tool rule (comprehend/owed-tools.ts)", () => {
  it("owes the named write and its server's lookup tool, never an unasked write", () => {
    const owed = owedTools({ task: TASK, allToolSchemas: [COIN, CREATE, SEARCH, MOVE] });
    expect(owedToolNames(owed)).toEqual([CREATE.name, SEARCH.name]);
    expect(owedToolNames(owedTools({ task: "What is the BTC price?", allToolSchemas: [COIN, CREATE, SEARCH] }))).toEqual([]);
  });

  it("discover-tools' task-relevant list leads with the owed tools", () => {
    expect(taskRelevantToolNames(TASK, [COIN, MOVE, CREATE, SEARCH, DISCOVER])().slice(0, 2)).toEqual([CREATE.name, SEARCH.name]);
  });
});

// ─── The resolver: an owed tool is visible in every disclosure mode ─────────

const surfaceInputs = (harness: ToolSurfaceInputs["harness"], over: Partial<ToolSurfaceInputs> = {}): ToolSurfaceInputs => ({
  augmented: [COIN, CREATE, SEARCH, MOVE, DISCOVER],
  finalAnswerSchema: FINAL,
  lazyMode: harness.lazyDisclosure,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [],
  relevantTools: [],
  allowedTools: [],
  toolsUsed: [],
  discovered: [],
  gateBlockedTools: [],
  missingRequiredTools: [],
  pruneMinTools: 2,
  catalog: [COIN, CREATE, SEARCH, MOVE],
  taskText: TASK,
  harness,
  owedTools: [CREATE.name, SEARCH.name],
  ...over,
});

describe("tool surface: the owed pin", () => {
  const modes = {
    discover: resolveHarnessConfig(fromDisclosureMode("discover")),
    auto: resolveHarnessConfig(fromDisclosureMode("auto")),
    all: resolveHarnessConfig(fromDisclosureMode("all")),
    lazy: resolveHarnessConfig({ lazyDisclosure: true, toolIndex: false }),
  } as const;

  for (const [mode, harness] of Object.entries(modes)) {
    it(`${mode}: the owed write and lookup ship, at least compact`, () => {
      const s = resolveToolSurface(surfaceInputs(harness));
      const visible = s.visible.map((t) => t.name);
      expect(visible).toContain(CREATE.name);
      expect(visible).toContain(SEARCH.name);
      expect(["full", "compact"]).toContain(s.allocation?.entries.get(CREATE.name)?.presentation);
    });
  }

  it("discover: owed tools ship compact and are recorded as pinned by the owed rule; the unasked write stays hidden", () => {
    const s = resolveToolSurface(surfaceInputs(modes.discover));
    expect(s.allocation?.entries.get(CREATE.name)?.presentation).toBe("compact");
    expect(s.owedPinned).toEqual([CREATE.name, SEARCH.name]);
    expect(s.reasons.get(CREATE.name)).toContain("owed");
    expect(s.visible.map((t) => t.name)).not.toContain(MOVE.name);
    // Without owed tools strict discover is unchanged: meta only.
    expect(resolveToolSurface(surfaceInputs(modes.discover, { owedTools: [] })).visible.map((t) => t.name)).toEqual([DISCOVER.name]);
  });

  it("permission bounds the pin: a deny-listed or not-allowlisted owed tool does not ship", () => {
    expect(resolveToolSurface(surfaceInputs(modes.discover, { forbiddenTools: [CREATE.name] })).visible.map((t) => t.name)).not.toContain(CREATE.name);
    expect(resolveToolSurface(surfaceInputs(modes.discover, { allowedTools: [COIN.name] })).visible.map((t) => t.name)).not.toContain(CREATE.name);
  });

  it("auto under a tiny budget: owed tools ship compact past it (essential)", () => {
    const base = surfaceInputs(modes.auto, { taskText: "Get prices." });
    const s = resolveToolSurface({ ...base, allocator: { budget: 1, tier: "mid", cost: { full: () => 500, compact: () => 100 } } });
    // The allocator itself admits it (rule 3a, reason `ranked`, billed in the fill), not the
    // post-hoc index-to-compact conversion of a tool appended after allocation.
    expect(s.allocation?.entries.get(CREATE.name)).toMatchObject({ presentation: "compact", reason: "ranked" });
    expect(s.owedPinned).toContain(CREATE.name);
  });
});

// ─── Open work: an unshipped owed tool and plan posture are advisory ─────────

const openInput = (over: Partial<KernelInput> = {}) =>
  makeKernelInput({ task: TASK, availableToolSchemas: [COIN, CREATE], allToolSchemas: [COIN, CREATE], ...over });

describe("open work: the named write blocks only when the run could make it", () => {
  it("shipped on the last think call: evidence (blocks)", () => {
    const state = makeKernelState({ meta: { lastShippedTools: ["coin-quote", "notion_notion-create-pages"] } } as never);
    const named = openWork(state, openInput(), "").filter((w) => w.source === "requested-action");
    expect(named.map((w) => w.basis)).toContain("evidence");
  });

  it("not shipped on the last think call: advisory, and says why", () => {
    const state = makeKernelState({ meta: { lastShippedTools: ["coin-quote"] } } as never);
    const work = openWork(state, openInput(), "");
    expect(blockingWork(work)).toEqual([]);
    const item = work.find((w) => w.advisoryBecause !== undefined);
    expect(item?.advisoryBecause).toBe("owed-tool-unshipped");
    expect(item?.text).toContain("advisory: the tool was not on this turn's tool list");
  });

  it("no wire record (first turn, text-parse, answer turn): unchanged, evidence", () => {
    expect(openWork(makeKernelState({}), openInput(), "").some((w) => w.basis === "evidence")).toBe(true);
  });

  it("plan posture: the named write and a posture-blocked write call are advisory (plan-posture)", () => {
    const state = makeKernelState({ meta: { lastShippedTools: ["notion_notion-create-pages"] } } as never);
    const work = openWork(state, openInput({ posture: "plan" }), "");
    expect(blockingWork(work)).toEqual([]);
    expect(work.filter((w) => w.advisoryBecause === "plan-posture").length).toBeGreaterThan(0);
  });

  it("the exit gate records the downgrade as an `open-work-advisory` guard event", async () => {
    const guards: { guard: string; outcome: string; metadata?: Record<string, unknown> }[] = [];
    const state = makeKernelState({ iteration: 3, llmCalls: 3, meta: { lastShippedTools: ["coin-quote"] } } as never);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void guards.push({ guard: e.guard, outcome: e.outcome, metadata: e.metadata })));
        return yield* proposeExit({
          state,
          proposal: { proposedBy: "model", kind: "soft", reason: "end_turn", deliverable: modelSynthesisDeliverable({ type: "thought", content: ANSWER, iteration: 3 }) },
          input: openInput(),
          maxIterations: 10,
          taskId: "t",
        });
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(r.decision).toBe("accept");
    const adv = guards.find((g) => g.guard === OPEN_WORK_ADVISORY_GUARD);
    expect(adv?.outcome).toBe("warn");
    expect(adv?.metadata?.causes).toEqual(["owed-tool-unshipped"]);
  });
});

// ─── R1: the real runner under strict discover ───────────────────────────────

type Captured = { kind: "surface"; visible: readonly string[] } | { kind: "guard"; guard: string; outcome: string; outstanding: readonly string[] };

async function runDiscover(turns: TestTurn[]) {
  const inner = TestLLMService(turns);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({ ...inner, stream: (request) => inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors> }),
  );
  // discover-tools marks only the query match (the write is cut by the schema budget, as live).
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.gen(function* () {
        if (req.toolName === "discover-tools") {
          const ref = yield* currentDiscoveredToolsStore;
          yield* Ref.update(ref, (s) => new Set([...s, COIN.name]));
          return { success: true, result: "coin-quote: Get current cryptocurrency prices (now callable)" };
        }
        return { success: true, result: '{"prices":[{"symbol":"BTC","price":59755}]}' };
      }),
  });
  const events: Captured[] = [];
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("ToolSurfaceResolvedEmitted", (e) => Effect.sync(() => void events.push({ kind: "surface", visible: e.visible })));
      yield* bus.on("GuardFiredEmitted", (e) =>
        Effect.sync(() => {
          const outstanding = e.metadata?.outstanding;
          events.push({ kind: "guard", guard: e.guard, outcome: e.outcome, outstanding: Array.isArray(outstanding) ? outstanding.map(String) : [] });
        }));
      return yield* provideTestEnvelope(
        executeReactive({
          taskDescription: TASK,
          taskType: "simple",
          memoryContext: "",
          availableTools: [COIN.name, CREATE.name],
          availableToolSchemas: [COIN, CREATE],
          allToolSchemas: [COIN, CREATE],
          allowedTools: [COIN.name, CREATE.name],
          config: defaultReasoningConfig,
        }),
        buildRunEnvelope({ harness: fromDisclosureMode("discover") }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(llm, tools, EventBusLive))),
  );
  return { result, events };
}

describe("R1: strict discover, a requested Notion create, the model answers in text", () => {
  it("the owed write is on the surface, and the exit gate never names a tool that turn's surface hid", async () => {
    const { events } = await runDiscover([
      { toolCall: { name: "discover-tools", args: { query: "crypto price" } } },
      { toolCall: { name: "coin-quote", args: { coins: ["BTC"] } } },
      { text: ANSWER },
      { text: ANSWER },
      { text: ANSWER },
      { text: ANSWER },
      { text: ANSWER },
    ]);
    const surfaces = events.filter((e): e is Extract<Captured, { kind: "surface" }> => e.kind === "surface");
    expect(surfaces.length).toBeGreaterThan(0);
    // The owed write ships from turn 1 (before: never on the wire under strict discover).
    expect(surfaces.every((s) => s.visible.includes(CREATE.name))).toBe(true);
    expect(events.some((e) => e.kind === "guard" && e.guard === OWED_TOOL_PINNED_GUARD && e.outcome === "redirect")).toBe(true);
    // The invariant: every tool an exit-gate outstanding item names is in the latest surface's visible set.
    let visible: readonly string[] = [];
    let demanded = false;
    const known = new Set([COIN.name, CREATE.name]);
    for (const e of events) {
      if (e.kind === "surface") visible = e.visible;
      else if (e.guard === "exit_gate") {
        for (const tool of e.outstanding.flatMap(backticked).filter((n) => known.has(n))) {
          expect(visible).toContain(tool);
          if (tool === CREATE.name) demanded = true;
        }
      }
    }
    // The demand is kept (it is right: the write was asked for and never ran), now for a shipped tool.
    expect(demanded).toBe(true);
  }, 30000);
});

// ─── R2: plan posture, the presented plan ends the run ───────────────────────

describe("R2: plan posture with a requested write", () => {
  it("the recorded plan is the deliverable: no exit-gate block over the write, the run ends done", async () => {
    const TODO: ToolSchema = {
      name: "todo",
      description: "checklist",
      parameters: [
        { name: "action", type: "string", required: true },
        { name: "items", type: "array", required: false },
      ],
    } as ToolSchema;
    const plan = ["Get prices with coin-quote", "Write the markdown report", "Create the Notion page with notion/notion-create-pages"];
    const planText = `Plan:\n${plan.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
    const guards: { guard: string; outcome: string; metadata?: Record<string, unknown> }[] = [];
    const input = {
      task: TASK,
      availableToolSchemas: [COIN, CREATE, TODO],
      allToolSchemas: [COIN, CREATE, TODO],
      metaTools: { todo: true },
      posture: "plan",
      contextProfile: { tier: "local" },
    } as KernelInput;
    const opts: KernelRunOptions = { maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "r2", modelId: "llama3.2:3b" };
    const toolLayer = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: "ok" }),
      getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [] }),
    });
    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void guards.push({ guard: e.guard, outcome: e.outcome, metadata: e.metadata })));
        const pass = yield* runPass(reactKernel, input, opts);
        return pass.state as KernelState;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestLLMServiceLayer([{ toolCall: { name: "todo", args: { action: "add", items: plan } } }, { text: planText }, { text: planText }, { text: planText }]),
            toolLayer,
            EventBusLive,
          ),
        ),
      ),
    );
    const blockedOnWrite = guards.filter(
      (g) => g.guard === "exit_gate" && g.outcome === "block" && JSON.stringify(g.metadata?.outstanding ?? []).includes("requested change"),
    );
    expect(blockedOnWrite).toEqual([]);
    expect(state.status).toBe("done");
    expect(guards.some((g) => g.guard === OPEN_WORK_ADVISORY_GUARD && JSON.stringify(g.metadata?.causes).includes("plan-posture"))).toBe(true);
  }, 30000);
});
