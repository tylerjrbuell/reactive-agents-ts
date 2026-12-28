import { describe, it, expect } from "bun:test";
import { project, type AssemblyInput } from "../project.js";
import { EventLog, type AgentEvent } from "../event-log.js";
import { ResultStore } from "../result-store.js";
import { resolveCapability } from "../capability.js";
import { resolveHarnessConfig, type ObservationMaskingConfig } from "../../harness-config.js";

const cap = resolveCapability({ window: 200000, outputBudget: 4000, dialect: "native-fc", tier: "mid" });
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

const big = (n: number, tool = "web-search"): Call[] => Array.from({ length: n }, () => ({ tool, size: 1000 }));
const text = (m: { content: unknown }): string => (typeof m.content === "string" ? m.content : "");

describe("observationMasking stage", () => {
  it("(a) keeps the newest k verbatim, masks older large ones to one line, leaves older small ones", () => {
    const calls: Call[] = [{ tool: "web-search", size: 1000 }, { tool: "web-search", size: 100 }, ...big(4)];
    const r = results(calls, { enabled: true, cadence: "immediate" });
    expect(r).toHaveLength(6);
    expect(text(r[0]!)).toMatch(/^\[observation masked: web-search returned \d+ chars \/ 1 lines; ref _tool_result_0/);
    expect(text(r[0]!)).not.toContain("\n");
    expect(text(r[1]!)).toContain("web-search-1 "); // 100 chars: untouched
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
      { tool: "recall", size: 1000 },
      { tool: "manage-agents", size: 1000 },
      { tool: "manage-processes", size: 1000 },
      { tool: "discover-tools", size: 1000 },
      { tool: "activate-skill", size: 1000 },
      { tool: "final-answer", size: 1000 },
      { tool: "web-search", size: 1000, preserve: true },
      { tool: "web-search", size: 1000, notRun: true },
      ...big(4),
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
    expect(maskedTrace).toHaveLength(6);
    expect(maskedTrace[0]!.tool).toBe("web-search");
    expect(maskedTrace[0]!.rawChars).toBeGreaterThan(maskedTrace[0]!.chars);
    expect(a.trace.stages.map((s) => s.name)).toContain("observationMasking");
  });
});
