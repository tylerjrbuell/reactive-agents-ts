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
const pressureCap = resolveCapability({ window: 8192, outputBudget: 1024, dialect: "native-fc", tier: "mid" });
const cloudPressureCap = resolveCapability({ window: 8192, outputBudget: 1024, dialect: "native-fc", tier: "frontier", supportsPromptCaching: true });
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

const big = (n: number, tool = "web-search"): Call[] => Array.from({ length: n }, () => ({ tool, size: 4500 }));
const text = (m: { content: unknown }): string => (typeof m.content === "string" ? m.content : "");

describe("observationMasking stage", () => {
  it("(a) keeps the newest k verbatim, masks older large ones to one line, leaves older small ones", () => {
    const calls: Call[] = [{ tool: "web-search", size: 4500 }, { tool: "web-search", size: 1000 }, ...big(2)];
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

  it("(d) cuts tool_result chars by at least 35% on a 10-turn trajectory under pressure (>=55%)", () => {
    const calls: Call[] = Array.from({ length: 10 }, (_, i) => ({ tool: i % 2 ? "file-read" : "web-search", size: 4500 }));
    const total = (r: ReturnType<typeof results>) => r.reduce((s, m) => s + text(m).length, 0);
    const off = total(project({ ...input(calls), capability: pressureCap }).request.messages.filter((m) => m.role === "tool_result"));
    const on = total(project({ ...input(calls, { enabled: true }), capability: pressureCap }).request.messages.filter((m) => m.role === "tool_result"));
    expect(1 - on / off).toBeGreaterThanOrEqual(0.35);
  });

  it("(e) disabled switch projects byte-identically to unconfigured assembly; enabled masks when pressure crosses >=55%", () => {
    const calls = [...big(10), { tool: "recall", size: 900 }];
    const unmasked = JSON.stringify(project({ ...input(calls), capability: pressureCap }));
    expect(JSON.stringify(project({ ...input(calls, { enabled: false }), capability: pressureCap }))).toBe(unmasked);
    expect(project({ ...input(calls, { enabled: true }), capability: pressureCap }).request.messages).not.toEqual(
      project({ ...input(calls), capability: pressureCap }).request.messages,
    );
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
    const a = project({ ...input(calls, { enabled: true }), capability: pressureCap });
    const b = project({ ...input(calls, { enabled: true }), capability: pressureCap });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const maskedTrace = a.trace.messages.filter((m) => m.projection === "masked");
    expect(maskedTrace.length).toBeGreaterThanOrEqual(6);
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

  it("(1) large older observations mask on pressure threshold (>=55%) and shrink prompt chars materially (including cloud >= 2000 tokens)", () => {
    const calls: Call[] = Array.from({ length: 6 }, (_, i) => ({ tool: i % 2 ? "file-read" : "web-search", size: 4500 }));
    const offInput = { ...input(calls, { enabled: false }), capability: cloudPressureCap };
    const onInput = { ...input(calls, { enabled: true }), capability: cloudPressureCap };
    const offChars = project(offInput).request.messages.reduce((s, m) => s + text(m).length, 0);
    const onProj = project(onInput);
    const onChars = onProj.request.messages.reduce((s, m) => s + text(m).length, 0);

    expect(onProj.trace.messages.filter((m) => m.projection === "masked").length).toBeGreaterThanOrEqual(2);
    expect(1 - onChars / offChars).toBeGreaterThan(0.35);
  });

  it("(2) masked res_<hex> handles emit a recall pointer, spill to spilledRefs, and restore 100% via recall without found:false", async () => {
    const store = new ResultStore();
    const events: AgentEvent[] = [{ kind: "goal", text: "find all sentinels" }];
    const payloads: string[] = [];
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const payload = `TURN_${i}_HEAD sentinel-alpha-${i}\n${"data-row ".repeat(480)}\nTURN_${i}_TAIL sentinel-omega-${i}`;
      payloads.push(payload);
      const ref = store.put("web-search", payload);
      expect(ref.startsWith("res_")).toBe(true);
      refs.push(ref);
      events.push({ kind: "tool_called", tool: "web-search", callId: `c${i}`, args: { i } });
      events.push({ kind: "tool_result", callId: `c${i}`, ref, shape: "string" });
    }

    const proj = project({
      log: new EventLog(events),
      capability: pressureCap,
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

  it("(3) pressure-gated coarse batched cadence: zero masking below 55%, one coarse sweep at >=55%, then append-only warm KV cache on subsequent turns", () => {
    const calls = big(8);
    // On 8192-token window: 55% = ~4506 tokens (~18K chars).
    // Each 4500-char result ≈ 1125 tokens.
    // n=1..3 (<=3.4K tok < 55%): ZERO masking (append-only, warm KV cache)
    const textsAt = (n: number) =>
      project({ ...input(calls.slice(0, n), { enabled: true }, [RECALL_SCHEMA]), capability: pressureCap })
        .request.messages.filter((m) => m.role === "tool_result")
        .map(text);

    expect(textsAt(3).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=4 crosses >=55% (~4.5K tok): coarse sweep masks 0..1, opens headroom
    const t4 = textsAt(4);
    expect(t4.slice(0, 2).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(t4.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=5 stays below 55% after coarse sweep: prefix 0..3 is 100% byte-identical (warm KV cache!)
    const t5 = textsAt(5);
    expect(t5.slice(0, 4)).toEqual(t4);
    expect(t5[4]!).not.toStartWith("[observation masked:");
    // n=6 crosses >=55% again: second coarse epoch sweeps 2..3 while 0..1 stays write-once byte-identical
    const t6 = textsAt(6);
    expect(t6.slice(0, 2)).toEqual(t4.slice(0, 2));
    expect(t6.slice(0, 4).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(t6.slice(4).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
    // n=7 stays below 55% after epoch 2: prefix 0..5 is 100% byte-identical
    const t7 = textsAt(7);
    expect(t7.slice(0, 6)).toEqual(t6);
  });

  it("(4) small (<= 1500 chars) and latest-turn (newest 2) observations stay unmasked under pressure", () => {
    const calls: Call[] = [
      { tool: "web-search", size: 1200 }, // small older -> stays unmasked
      { tool: "web-search", size: 5500 }, // oversized older -> masked
      { tool: "web-search", size: 5500 }, // newest 2 -> stays unmasked
      { tool: "web-search", size: 5500 }, // newest 1 -> stays unmasked
    ];
    const r = project({ ...input(calls, { enabled: true }), capability: pressureCap })
      .request.messages.filter((m) => m.role === "tool_result")
      .map(text);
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

  it("(6) low-pressure (<55%) performs ZERO masking (even for >4000-char results) to keep KV cache warm; >=55% sweeps cleanly; already-masked placeholders are write-once immutable", async () => {
    // 2.5 KB tool results across multiple turns at ~25% of a 32K window (~8K tokens) stay unmasked
    const cap32k = resolveCapability({ window: 32768, outputBudget: 4096, dialect: "native-fc", tier: "local" });
    const store = new ResultStore();
    const events: AgentEvent[] = [{ kind: "goal", text: "compare sources" }];
    for (let i = 0; i < 6; i++) {
      const ref = store.put("web-search", `modest-${i} ${"m".repeat(2500)}`);
      events.push({ kind: "tool_called", tool: "web-search", callId: `m_${i}`, args: { q: `q${i}` } });
      events.push({ kind: "tool_result", callId: `m_${i}`, ref, shape: "string" });
    }
    const lowProj = project({
      log: new EventLog(events),
      capability: cap32k,
      store,
      persona: { system: "P".repeat(16000) }, // ~4K system + ~4K thread ≈ 8K / 32K (~25%)
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const lowResults = lowProj.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(lowResults).toHaveLength(6);
    expect(lowResults.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);

    // Even >4000-char results stay unmasked below 55% utilization (no per-turn KV-cache churn)
    const oversizedStore = new ResultStore();
    const oversizedEvents: AgentEvent[] = [{ kind: "goal", text: "compare sources" }];
    for (let i = 0; i < 4; i++) {
      const ref = oversizedStore.put("web-search", `huge-${i} ${"h".repeat(4500)}`);
      oversizedEvents.push({ kind: "tool_called", tool: "web-search", callId: `o_${i}`, args: { q: `q${i}` } });
      oversizedEvents.push({ kind: "tool_result", callId: `o_${i}`, ref, shape: "string" });
    }
    const lowOversizedProj = project({
      log: new EventLog(oversizedEvents),
      capability: cap32k,
      store: oversizedStore,
      persona: { system: "P" },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const lowOversizedResults = lowOversizedProj.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(lowOversizedResults.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);

    // High pressure (>= 55% of window) masks older results in one coarse sweep
    const highProj = project({
      log: new EventLog(events),
      capability: cap32k,
      store,
      persona: { system: "P".repeat(60000) }, // ~15K system + ~4K thread ≈ 19K / 32K (~58% >= 55%)
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true } }),
    });
    const highResults = highProj.request.messages.filter((m) => m.role === "tool_result").map(text);
    expect(highResults[0]!).toStartWith("[observation masked:");
    expect(highResults[1]!).toStartWith("[observation masked:");
    expect(highResults[5]!).toContain("modest-5 ");

    // Write-once immutable: running observationMaskingStage a second time on already-masked placeholders never rewrites or strips them
    const { observationMaskingStage } = await import("./observation-masking.js");
    const firstMaskedContent = highResults[0]!;
    const secondPass = observationMaskingStage({
      log: new EventLog(events),
      capability: cap32k,
      store,
      persona: { system: "P".repeat(60000) },
      tools: { schemas: [RECALL_SCHEMA] },
      harness: resolveHarnessConfig({ observationMasking: { enabled: true, cadence: "immediate", minCharsToMask: 10 } }),
      systemPrompt: highProj.request.systemPrompt,
      messages: highProj.request.messages,
      toolSchemas: highProj.request.tools,
      trace: highProj.trace,
    });
    const afterSecondPass = secondPass.messages.filter((m) => m.role === "tool_result").map(text);
    expect(afterSecondPass[0]!).toBe(firstMaskedContent);
  });
});
