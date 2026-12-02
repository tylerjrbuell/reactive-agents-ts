import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { attributeFailure, loadTrace } from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";
import { canonTool, sameTool } from "../src/attribution-facts.js";

// Pins for the owed-call drop (capable-tier no-harm audit,
// wiki/Research/Harness-Reports/2026-12-02-guard-no-harm-audit.md, instrument
// note). Real run 01M8TDTKS28EDQHGW29RZZZ63N: the model's last think sent a
// corrected `notion/notion-create-pages` call (as the provider-sanitized wire name
// `notion_notion-create-pages`); the pending-batch rule dropped it at the iteration
// cap (`pending_batch` warn, `cause: run-budget-exhausted`) while the exit gate still
// listed that tool's action as owed. Attribution read it as `environment:budget-cap`.
// The fixture is synthetic (invented task, ids and tools) with the same shape.

const fixture = join(import.meta.dir, "fixtures", "synthetic-owed-call-dropped-at-cap.jsonl");
const load = (): Promise<Trace> => loadTrace(fixture);
const without = (t: Trace, drop: (e: TraceEvent) => boolean): Trace => ({ ...t, events: t.events.filter((e) => !drop(e)) });

describe("attribution: an owed call the pending-batch rule dropped at the cap", () => {
  it("is harness:tool-call-dropped (decisive), not environment:budget-cap", async () => {
    const a = attributeFailure(await load());
    expect(a.verdict).toBe("harness");
    expect(a.reason).toBe("harness:tool-call-dropped");
    expect(a.confidence).toBe("decisive");
    expect(a.divergenceTurn).toEqual({ iter: 2, seq: 7 });
    expect(a.evidence.some((e) => e.seq === 8 && e.detail.includes("run-budget-exhausted"))).toBe(true);
    expect(a.evidence.some((e) => e.detail.includes("crm/crm-create-record"))).toBe(true);
  });

  it("a pure budget cap (no call pending at the end) stays environment:budget-cap", async () => {
    // Cut the last think's call and its pending-batch record: the cap ended a run with nothing in flight.
    const t = await load();
    const a = attributeFailure({
      ...t,
      events: t.events
        .filter((e) => !(e.kind === "guard-fired" && e.guard === "pending_batch"))
        .map((e) => (e.kind === "llm-exchange" && e.seq === 7 ? { ...e, response: { ...e.response, toolCalls: [] } } : e)),
    });
    expect(a.reason).toBe("environment:budget-cap");
  });

  it("a dropped call the run no longer owed is not this rule (budget-cap)", async () => {
    const t = await load();
    const a = attributeFailure({
      ...t,
      events: t.events.map((e) => {
        if (e.kind === "guard-fired" && e.guard === "exit_gate") return { ...e, metadata: { ...e.metadata, outstanding: [] } };
        if (e.kind === "run-completed") return { ...e, outcome: { ...e.outcome!, outstanding: ["write the final answer"] } };
        return e;
      }),
    });
    expect(a.reason).toBe("environment:budget-cap");
  });

  it("a dropped exact repeat of a call that already failed is not a harness loss", async () => {
    const t = await load();
    const failedArgs = { properties: { title: { title: [{ text: { content: "Widget A" } }] } }, body: "Widget A costs 12.50 USD." };
    const a = attributeFailure({
      ...t,
      events: t.events.map((e) => (e.kind === "llm-exchange" && e.seq === 7
        ? { ...e, response: { ...e.response, toolCalls: [{ id: "c3", name: "crm_crm-create-record", arguments: failedArgs }] } }
        : e)),
    });
    expect(a.reason).toBe("environment:budget-cap");
  });

  it("a repeat counts as identical when the tool recorded healed args (run 01M8TCEN55S94GYKNTG0RZXZ8G)", async () => {
    // The failed end records a healed form; the drop repeats the native args the model sent before.
    const t = await load();
    const nativeArgs = { pages: "[{\"title\": \"Widget A\"}]" };
    const a = attributeFailure({
      ...t,
      events: t.events.map((e) => {
        if (e.kind === "llm-exchange" && (e.seq === 4 || e.seq === 7)) {
          return { ...e, response: { ...e.response, toolCalls: [{ id: `c${e.seq}`, name: "crm_crm-create-record", arguments: nativeArgs }] } };
        }
        if (e.kind === "tool-call-end" && e.seq === 6) return { ...e, args: { pages: ["[{\"title\": \"Widget A\"}]"] } };
        return e;
      }),
    });
    expect(a.reason).toBe("environment:budget-cap");
  });

  it("without the pending-batch record the drop is not proven owed-and-dropped by the harness", async () => {
    const a = attributeFailure(without(await load(), (e) => e.kind === "guard-fired" && e.guard === "pending_batch"));
    expect(a.reason).not.toBe("harness:tool-call-dropped");
  });
});

describe("canonTool: provider-sanitized wire names are the registered tool", () => {
  it("folds `/` (sanitized to `_` on the wire) and `_` to `-`", () => {
    expect(sameTool("notion_notion-create-pages", "notion/notion-create-pages")).toBe(true);
    expect(sameTool("file_write", "file-write")).toBe(true);
    expect(canonTool(" Notion/Notion-Create-Pages ")).toBe("notion-notion-create-pages");
    expect(sameTool("file-read", "file-write")).toBe(false);
  });
});
