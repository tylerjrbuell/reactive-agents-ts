import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Ref } from "effect";
import { rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { currentScratchpadStore, makeRecallHandler } from "@reactive-agents/tools";
import { project, type AssemblyInput } from "../project.js";
import { EventLog, type AgentEvent } from "../event-log.js";
import { ResultStore } from "../result-store.js";
import { resolveCapability } from "../capability.js";
import { resolveHarnessConfig, type ObservationMaskingConfig } from "../../harness-config.js";
import {
  DEFAULT_BATCH_STRIDE,
  DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK,
  DEFAULT_KEEP_RECENT_TOOL_RESULTS,
  DEFAULT_MIN_CHARS_TO_MASK,
} from "../../harness-observation-masking.js";

const cap = resolveCapability({ window: 200000, outputBudget: 4000, dialect: "native-fc", tier: "mid" });
const cloudCap = resolveCapability({ window: 200000, outputBudget: 4000, dialect: "native-fc", tier: "frontier", supportsPromptCaching: true });
const RECALL_SCHEMA = { name: "recall", description: "recall", parameters: [] };

interface Call {
  readonly tool: string;
  readonly size: number;
  readonly preserve?: true;
  readonly notRun?: true;
}

/** A thread of `calls` (goal, then one tool_called + tool_result each), over `n` calls. */
function input(calls: readonly Call[], masking?: ObservationMaskingConfig, schemas: readonly unknown[] = []): AssemblyInput {
  const store = new ResultStore();
  const events: AgentEvent[] = [{ kind: "goal", text: "do the task" }];
  calls.forEach((c, i) => {
    const ref = `_tool_result_${i}`;
    store.putWithRef(ref, c.tool, `${c.tool}-${i} ${"x".repeat(c.size)}`);
    events.push({ kind: "tool_called", tool: c.tool, callId: `c${i}`, args: {} });
    events.push({
      kind: "tool_result",
      callId: `c${i}`,
      ref,
      shape: "string",
      ...(c.preserve ? { preserve: true as const } : {}),
      ...(c.notRun ? { notRun: true as const } : {}),
    });
  });
  return {
    log: new EventLog(events),
    capability: cap,
    store,
    persona: { system: "P" },
    tools: { schemas },
    ...(masking !== undefined ? { harness: resolveHarnessConfig({ observationMasking: masking }) } : {}),
  };
}

const results = (calls: readonly Call[], masking?: ObservationMaskingConfig, schemas: readonly unknown[] = []) =>
  project(input(calls, masking, schemas)).request.messages.filter((m) => m.role === "tool_result");

const big = (n: number, tool = "web-search"): Call[] => Array.from({ length: n }, () => ({ tool, size: 2000 }));
const text = (m: { content: unknown }): string => (typeof m.content === "string" ? m.content : "");

describe("observationMasking stage", () => {
  it("(a) keeps the newest k verbatim, masks older large ones to one line, leaves older small ones", () => {
    const calls: Call[] = [{ tool: "web-search", size: 2000 }, { tool: "web-search", size: 1000 }, ...big(2)];
    const r = results(calls, { enabled: true, cadence: "immediate" });
    expect(r).toHaveLength(4);
    expect(text(r[0]!)).toMatch(/^\[observation masked: web-search returned \d+ chars \/ 1 lines; ref _tool_result_0/);
    expect(text(r[0]!)).not.toContain("\n");
    expect(text(r[1]!)).toContain("web-search-1 "); // 1013 chars (<= 1500): untouched
    for (const m of r.slice(2)) expect(text(m)).toContain("xxxx");
  });

  it("(a) honors keepRecentToolResults and minCharsToMask", () => {
    const calls = big(5);
    const r = results(calls, { enabled: true, cadence: "immediate", keepRecentToolResults: 1, minCharsToMask: 5000 });
    expect(r.every((m) => !text(m).startsWith("[observation masked"))).toBe(true);
    const r2 = results(calls, { enabled: true, cadence: "immediate", keepRecentToolResults: 1 });
    expect(r2.filter((m) => text(m).startsWith("[observation masked"))).toHaveLength(4);
  });

  it("(b) never masks control tools, failed calls, refused calls or media results", () => {
    const calls: Call[] = [
      { tool: "recall", size: 2000 },
      { tool: "manage-agents", size: 2000 },
      { tool: "manage-processes", size: 2000 },
      { tool: "discover-tools", size: 2000 },
      { tool: "activate-skill", size: 2000 },
      { tool: "final-answer", size: 2000 },
      { tool: "web-search", size: 2000, preserve: true },
      { tool: "web-search", size: 2000, notRun: true },
      ...big(2),
    ];
    const r = results(calls, { enabled: true, cadence: "immediate" });
    for (const m of r.slice(0, 8)) expect(text(m).startsWith("[observation masked")).toBe(false);
  });

  it("(b) never masks a result carrying media parts", () => {
    const base = input(big(6), { enabled: true, cadence: "immediate" });
    const events: AgentEvent[] = base.log.events.map((e) =>
      e.kind === "tool_result" && e.callId === "c0"
        ? { ...e, parts: [{ type: "image" as const, source: { type: "url" as const, media_type: "image/png", data: "https://example.test/a.png" } }] }
        : e,
    );
    const r = project({ ...base, log: new EventLog(events) }).request.messages.filter((m) => m.role === "tool_result");
    expect(text(r[0]!).startsWith("[observation masked")).toBe(false);
    expect(text(r[1]!).startsWith("[observation masked")).toBe(true);
  });

  it("keeps pairing, ids, tool names and order; adds the recall hint only when offered", () => {
    const withoutRecall = project(input(big(7), { enabled: true, cadence: "immediate" })).request.messages;
    const withRecall = project(input(big(7), { enabled: true, cadence: "immediate" }, [RECALL_SCHEMA])).request.messages;
    for (const msgs of [withoutRecall, withRecall]) {
      const calls = msgs.flatMap((m) => (m.role === "assistant" ? (m.toolCalls as ReadonlyArray<{ readonly id: string }>).map((c) => c.id) : []));
      const answers = msgs.flatMap((m) => (m.role === "tool_result" ? [m.toolCallId] : []));
      expect(answers).toEqual(calls);
    }
    const masked = (msgs: typeof withRecall) => text(msgs.find((m) => m.role === "tool_result")!);
    expect(masked(withoutRecall)).not.toContain("recall(");
    expect(masked(withRecall)).toContain('re-read with recall({"key": "_tool_result_0"');
  });

  it("(c) system prompt is byte-identical across turns and equal to masking off", () => {
    const calls = big(10);
    for (let n = 1; n <= calls.length; n++) {
      const on = project(input(calls.slice(0, n), { enabled: true })).request.systemPrompt;
      const off = project(input(calls.slice(0, n))).request.systemPrompt;
      expect(on).toBe(off);
      expect(on).toBe(project(input(calls.slice(0, 1), { enabled: true })).request.systemPrompt);
    }
  });

  it("(d) cuts tool_result chars by at least 35% on a 10-turn trajectory", () => {
    const calls: Call[] = Array.from({ length: 10 }, (_, i) => ({ tool: i % 2 ? "file-read" : "web-search", size: 3000 }));
    const total = (r: ReturnType<typeof results>) => r.reduce((s, m) => s + text(m).length, 0);
    const off = total(results(calls));
    const on = total(results(calls, { enabled: true }));
    expect(1 - on / off).toBeGreaterThanOrEqual(0.35);
  });

  it("(e) disabled switch projects byte-identically to unconfigured assembly; enabled masks past stride boundary", () => {
    const calls = [...big(10), { tool: "recall", size: 900 }];
    const unmasked = JSON.stringify(project(input(calls)));
    expect(JSON.stringify(project(input(calls, { enabled: false })))).toBe(unmasked);
    expect(project(input(calls, { enabled: true })).request.messages).not.toEqual(project(input(calls)).request.messages);
  });

  it("(e) the stage returns the same ctx object when off", async () => {
    const { observationMaskingStage } = await import("./observation-masking.js");
    const { emptyTrace } = await import("../trace.js");
    const i = input(big(8), { enabled: false });
    const ctx = { ...i, systemPrompt: "", messages: [], toolSchemas: [], trace: emptyTrace(i.capability) };
    expect(observationMaskingStage(ctx)).toBe(ctx);
  });

  it("(f) is deterministic and records masked messages in the trace", () => {
    const calls = big(10);
    const a = project(input(calls, { enabled: true }));
    const b = project(input(calls, { enabled: true }));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const maskedTrace = a.trace.messages.filter((m) => m.projection === "masked");
    expect(maskedTrace).toHaveLength(8);
    expect(maskedTrace[0]!.tool).toBe("web-search");
    expect(maskedTrace[0]!.rawChars).toBeGreaterThan(maskedTrace[0]!.chars);
    expect(a.trace.stages.map((s) => s.name)).toContain("observationMasking");
  });
});

describe("observationMasking Wave C-1 Arm C calibration & recall restorability", () => {
  const prevBudget = process.env.RA_TOOL_RESULT_BUDGET_CHARS;
  afterEach(() => {
    if (prevBudget === undefined) delete process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    else process.env.RA_TOOL_RESULT_BUDGET_CHARS = prevBudget;
  });

  it("exposes calibrated Arm C defaults and honors RA_TOOL_RESULT_BUDGET_CHARS when minCharsToMask is omitted", () => {
    expect(DEFAULT_KEEP_RECENT_TOOL_RESULTS).toBe(2);
    expect(DEFAULT_BATCH_STRIDE).toBe(2);
    expect(DEFAULT_MIN_CHARS_TO_MASK).toBe(1500);
    expect(DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK).toBe(2000);

    delete process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    expect(resolveHarnessConfig().observationMasking).toEqual({
      enabled: true,
      cadence: "batched",
      batchStride: 2,
      keepRecentToolResults: 2,
      minCharsToMask: 1500,
    });

    process.env.RA_TOOL_RESULT_BUDGET_CHARS = "650";
    expect(resolveHarnessConfig().observationMasking?.minCharsToMask).toBe(650);
    expect(resolveHarnessConfig({ observationMasking: { enabled: true, minCharsToMask: 4000 } }).observationMasking?.minCharsToMask).toBe(4000);
  });

  it("(1) large older observations mask on batch boundary and shrink prompt chars materially (including cloud >= 2000 tokens)", () => {
    const calls: Call[] = Array.from({ length: 6 }, (_, i) => ({ tool: i % 2 ? "file-read" : "web-search", size: 2200 }));
    const offInput = { ...input(calls, { enabled: false }), capability: cloudCap };
    const onInput = { ...input(calls, { enabled: true }), capability: cloudCap };
    const offChars = project(offInput).request.messages.reduce((s, m) => s + text(m).length, 0);
    const onProj = project(onInput);
    const onChars = onProj.request.messages.reduce((s, m) => s + text(m).length, 0);

    expect(onProj.trace.messages.filter((m) => m.projection === "masked")).toHaveLength(4);
    expect(1 - onChars / offChars).toBeGreaterThan(0.5);
  });

  it("(2) masked res_<hex> handles emit a recall pointer, spill to spilledRefs, and restore 100% via recall without found:false", async () => {
    const store = new ResultStore();
    const events: AgentEvent[] = [{ kind: "goal", text: "find all sentinels" }];
    const payloads: string[] = [];
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const payload = `TURN_${i}_HEAD sentinel-alpha-${i}\n${"data-row ".repeat(240)}\nTURN_${i}_TAIL sentinel-omega-${i}`;
      payloads.push(payload);
      const ref = store.put("web-search", payload);
      expect(ref.startsWith("res_")).toBe(true);
      refs.push(ref);
      events.push({ kind: "tool_called", tool: "web-search", callId: `c${i}`, args: { i } });
      events.push({ kind: "tool_result", callId: `c${i}`, ref, shape: "string" });
    }

    const proj = project({
      log: new EventLog(events),
      capability: cap,
      store,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });

    const toolResults = proj.request.messages.filter((m) => m.role === "tool_result");
    expect(text(toolResults[0]!)).toContain(`[observation masked: web-search`);
    expect(text(toolResults[0]!)).toContain(`re-read with recall({"key": "${refs[0]!}"`);
    expect(text(toolResults[1]!)).toContain(`re-read with recall({"key": "${refs[1]!}"`);
    expect(proj.spilledRefs?.get(refs[0]!)).toBe(payloads[0]!);
    expect(proj.spilledRefs?.get(refs[1]!)).toBe(payloads[1]!);

    const restored = await Effect.runPromise(
      withRunScope(rootContext("mask-recall-restore", "agent-mask"))(
        Effect.gen(function* () {
          const spRef = yield* currentScratchpadStore;
          yield* Ref.update(spRef, (m) => {
            const next = new Map(m);
            for (const [k, v] of proj.spilledRefs ?? []) next.set(k, v);
            return next;
          });
          const recall = makeRecallHandler();
          const r0 = yield* recall({ key: refs[0]!, full: true });
          const r1 = yield* recall({ key: refs[1]!, full: true });
          return [r0, r1] as const;
        }),
      ),
    );

    for (let i = 0; i < 2; i++) {
      const res = restored[i] as { found?: boolean; key?: string; content?: string };
      expect(res.found).not.toBe(false);
      expect(res.key).toBe(refs[i]!);
      expect(res.content).toBe(payloads[i]!);
    }
  });

  it("(3) earlier masked prefix entries stay byte-identical across subsequent turns (KV-cache prefix stability)", () => {
    const calls = big(8);
    const textsAt = (n: number) => results(calls.slice(0, n), { enabled: true }, [RECALL_SCHEMA]).map(text);

    // n=3: past=1 -> boundary=0 (nothing masked)
    expect(textsAt(3).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=4: past=2 -> boundary=2 (0..1 masked, 2..3 verbatim)
    const t4 = textsAt(4);
    expect(t4.slice(0, 2).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(t4.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=5: past=3 -> boundary=2 (0..1 byte-identical to n=4; 2..4 verbatim)
    const t5 = textsAt(5);
    expect(t5.slice(0, 2)).toEqual(t4.slice(0, 2));
    expect(t5.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=6: past=4 -> boundary=4 (0..1 still byte-identical; 2..3 newly masked; 4..5 verbatim)
    const t6 = textsAt(6);
    expect(t6.slice(0, 2)).toEqual(t4.slice(0, 2));
    expect(t6.slice(0, 4).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(t6.slice(4).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=7: past=5 -> boundary=4 (0..3 byte-identical to n=6; 4..6 verbatim)
    const t7 = textsAt(7);
    expect(t7.slice(0, 4)).toEqual(t6.slice(0, 4));
    expect(t7.slice(4).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
  });

  it("(4) small (<= 1500 chars) and latest-turn (newest 2) observations stay unmasked", () => {
    const calls: Call[] = [
      { tool: "web-search", size: 1200 }, // small older -> stays unmasked
      { tool: "web-search", size: 2200 }, // large older -> masked
      { tool: "web-search", size: 2200 }, // newest 2 -> stays unmasked
      { tool: "web-search", size: 2200 }, // newest 1 -> stays unmasked
    ];
    const r = results(calls, { enabled: true }).map(text);
    expect(r[0]!).not.toStartWith("[observation masked:");
    expect(r[1]!).toStartWith("[observation masked:");
    expect(r[2]!).not.toStartWith("[observation masked:");
    expect(r[3]!).not.toStartWith("[observation masked:");
  });

  it("(5) 4 parallel 2KB tool results from the most recent assistant turn all remain visible on the next turn (0 masked); older turns still mask with recall handles", () => {
    const store = new ResultStore();
    const parallelEvents: AgentEvent[] = [{ kind: "goal", text: "compare four sources" }];
    const refs: string[] = [];
    // Turn 1: 4 parallel 2KB web-search tool calls in ONE assistant turn
    for (let i = 0; i < 4; i++) {
      parallelEvents.push({ kind: "tool_called", tool: "web-search", callId: `p${i}`, args: { q: `topic-${i}` } });
    }
    for (let i = 0; i < 4; i++) {
      const ref = store.put("web-search", `source-${i} ${"x".repeat(2048)}`);
      refs.push(ref);
      parallelEvents.push({ kind: "tool_result", callId: `p${i}`, ref, shape: "string" });
    }

    // Turn 2 assembly: all 4 parallel results from Turn 1 MUST stay 100% unmasked
    const turn2 = project({
      log: new EventLog(parallelEvents),
      capability: cap,
      store,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const turn2Results = turn2.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(turn2Results).toHaveLength(4);
    expect(turn2Results.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);
    for (let i = 0; i < 4; i++) expect(turn2Results[i]!).toContain(`source-${i} `);

    // Turn 3 assembly (after Turn 2 executes another tool call under tight context):
    // Turn 1 is now an older turn, so its aged results mask cleanly with restorable recall handles,
    // while Turn 2's latest result stays verbatim.
    const refNext = store.put("web-search", `followup ${"y".repeat(2048)}`);
    const turn3Events: AgentEvent[] = [
      ...parallelEvents,
      { kind: "tool_called", tool: "web-search", callId: "p4", args: { q: "followup" } },
      { kind: "tool_result", callId: "p4", ref: refNext, shape: "string" },
    ];
    const tightCap = resolveCapability({ window: 4096, outputBudget: 512, dialect: "native-fc", tier: "local" });
    const turn3 = project({
      log: new EventLog(turn3Events),
      capability: tightCap,
      store,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const turn3Results = turn3.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(turn3Results).toHaveLength(5);
    expect(turn3Results[0]!).toStartWith("[observation masked: web-search");
    expect(turn3Results[0]!).toContain(`re-read with recall({"key": "${refs[0]!}"`);
    expect(turn3Results[1]!).toStartWith("[observation masked: web-search");
    expect(turn3Results[1]!).toContain(`re-read with recall({"key": "${refs[1]!}"`);
    expect(turn3.spilledRefs?.get(refs[0]!)).toBe(`source-0 ${"x".repeat(2048)}`);
    expect(turn3.spilledRefs?.get(refs[1]!)).toBe(`source-1 ${"x".repeat(2048)}`);
    expect(turn3Results[4]!).toContain("followup ");
  });

  it("(6) Turn N-1 modest (<=4000 chars) outputs stay unmasked at low context pressure (<50%), and mask cleanly at high pressure (>=50%), oversized (>4000 chars), or Turn N-2+", () => {
    const store = new ResultStore();
    const events: AgentEvent[] = [{ kind: "goal", text: "compare sources" }];
    // Turn 1 (Turn N-1 after Turn 2 runs): 4 parallel modest 2KB results
    for (let i = 0; i < 4; i++) {
      events.push({ kind: "tool_called", tool: "web-search", callId: `t1_${i}`, args: { q: `q${i}` } });
    }
    for (let i = 0; i < 4; i++) {
      const ref = store.put("web-search", `modest-${i} ${"m".repeat(2000)}`);
      events.push({ kind: "tool_result", callId: `t1_${i}`, ref, shape: "string" });
    }
    // Turn 2 (Turn N): 1 followup call
    const ref2 = store.put("web-search", `latest ${"z".repeat(2000)}`);
    events.push({ kind: "tool_called", tool: "web-search", callId: "t2_0", args: { q: "latest" } });
    events.push({ kind: "tool_result", callId: "t2_0", ref: ref2, shape: "string" });

    // Low pressure (< 50% of 200k window): Turn N-1 modest (<=4000 chars) results stay unmasked
    const lowPressure = project({
      log: new EventLog(events),
      capability: cap,
      store,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const lowResults = lowPressure.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(lowResults).toHaveLength(5);
    expect(lowResults.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);

    // Oversized (> 4000 chars) on Turn N-1 still masks even at low pressure
    const oversizedStore = new ResultStore();
    const oversizedEvents: AgentEvent[] = [{ kind: "goal", text: "compare sources" }];
    for (let i = 0; i < 4; i++) {
      oversizedEvents.push({ kind: "tool_called", tool: "web-search", callId: `o1_${i}`, args: { q: `q${i}` } });
    }
    for (let i = 0; i < 4; i++) {
      const ref = oversizedStore.put("web-search", `huge-${i} ${"h".repeat(4500)}`);
      oversizedEvents.push({ kind: "tool_result", callId: `o1_${i}`, ref, shape: "string" });
    }
    const oRef2 = oversizedStore.put("web-search", `latest ${"z".repeat(2000)}`);
    oversizedEvents.push({ kind: "tool_called", tool: "web-search", callId: "o2_0", args: { q: "latest" } });
    oversizedEvents.push({ kind: "tool_result", callId: "o2_0", ref: oRef2, shape: "string" });
    const oversizedProj = project({
      log: new EventLog(oversizedEvents),
      capability: cap,
      store: oversizedStore,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const oversizedResults = oversizedProj.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(oversizedResults[0]!).toStartWith("[observation masked:");
    expect(oversizedResults[1]!).toStartWith("[observation masked:");

    // Turn N-2+ masks cleanly even at low pressure and modest size
    const ref3 = store.put("web-search", `turn3 ${"q".repeat(2000)}`);
    const olderTurnEvents: AgentEvent[] = [
      ...events,
      { kind: "tool_called", tool: "web-search", callId: "t3_0", args: { q: "turn3" } },
      { kind: "tool_result", callId: "t3_0", ref: ref3, shape: "string" },
    ];
    const olderTurnProj = project({
      log: new EventLog(olderTurnEvents),
      capability: cap,
      store,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const olderResults = olderTurnProj.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(olderResults[0]!).toStartWith("[observation masked:");
    expect(olderResults[1]!).toStartWith("[observation masked:");
    expect(olderResults[5]!).toContain("turn3 ");
  });
});
