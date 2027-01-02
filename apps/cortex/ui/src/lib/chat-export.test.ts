import { describe, expect, test } from "bun:test";
import { buildRunTrees, exportFilename, exportUrl, fetchExport, parseTurnTraceResponse, RECENT_TRACE_WINDOW_MS, runViewHref, traceNotFoundMessage, traceUrl, transcriptText } from "./chat-export.js";

test("runViewHref links a run id to its run view page", () => {
  expect(runViewHref("01ABC")).toBe("/run/01ABC");
  expect(runViewHref("a/b")).toBe("/run/a%2Fb");
});
import { countByCategory } from "./stores/timeline-filter.js";

const line = (o: Record<string, unknown>) => JSON.stringify(o);
const root = "ROOT";
const base = (runId: string, extra: Record<string, unknown> = {}) => ({ runId, rootRunId: root, timestamp: 1, seq: 0, ...extra });

const jsonl = [
  line(base(root, { kind: "run-started", iter: -1, task: "t", model: "m", provider: "p", config: {}, depth: 0 })),
  line(base(root, { kind: "llm-exchange", iter: 0, provider: "p", model: "m", requestKind: "stream", systemPrompt: "s", messages: [{ role: "user", content: "hi" }], toolSchemaNames: [], response: { content: "thinking", tokensIn: 10, tokensOut: 5, costUsd: 0.01, durationMs: 40 } })),
  line(base(root, { kind: "entropy-scored", iter: 0, composite: 0.3 })),
  line(base(root, { kind: "tool-call-start", iter: 0, toolName: "web-search", args: { q: "x" } })),
  line(base(root, { kind: "tool-call-end", iter: 0, toolName: "web-search", result: "hits", durationMs: 7, ok: true })),
  line(base("KID", { kind: "run-started", iter: -1, task: "sub", model: "m", provider: "p", config: {}, parentRunId: root, depth: 1 })),
  line(base("KID", { kind: "llm-exchange", iter: 0, provider: "p", model: "m", requestKind: "stream", systemPrompt: "", messages: [], toolSchemaNames: [], response: { content: "child thought", tokensIn: 1, tokensOut: 1 } })),
  line(base("KID", { kind: "run-completed", iter: -1, status: "success", output: "child done", totalTokens: 2, totalCostUsd: 0, durationMs: 5 })),
  "not json",
  line(base(root, { kind: "run-completed", iter: -1, status: "success", output: "the answer", totalTokens: 15, totalCostUsd: 0.01, durationMs: 90 })),
].join("\n");

describe("buildRunTrees", () => {
  const trees = buildRunTrees(jsonl);

  test("returns one root with the sub-agent run nested under its parent", () => {
    expect(trees).toHaveLength(1);
    expect(trees[0]!.runId).toBe(root);
    expect(trees[0]!.children.map((c) => [c.runId, c.depth, c.name])).toEqual([["KID", 1, "sub"]]);
  });

  test("an iteration becomes a TraceFrameCard frame with tool and tokens; the output becomes a final frame", () => {
    const frames = trees[0]!.frames;
    expect(frames[0]).toMatchObject({
      iteration: 0,
      llmThought: "thinking",
      tokensUsed: 15,
      durationMs: 40,
      estimatedCost: 0.01,
      entropy: 0.3,
      toolsThisStep: ["web-search"],
      toolName: "web-search",
      observation: "hits",
      model: "m",
    });
    expect(frames.at(-1)).toMatchObject({ kind: "final", thought: "the answer" });
    expect(trees[0]!.status).toBe("done");
  });

  // The chat drawer's Timeline tab read `timeline`, which the chat path never fed (always "0" counts).
  test("a run with a tool call yields timeline rows for reasoning, LLM calls and tools", () => {
    const counts = countByCategory(trees[0]!.timeline.flatMap((g) => g.rows));
    expect(counts.reasoning).toBe(2); // the model's text + the final answer
    expect(counts.llm).toBe(1);
    expect(counts.tool).toBe(2); // start + end
    expect(trees[0]!.timeline.map((g) => g.iteration)).toEqual([0]);
    const kinds = trees[0]!.timeline[0]!.rows.map((r) => r.kind);
    expect(kinds).toEqual(["run-started", "reasoning-thought", "llm-exchange", "entropy-scored", "tool-call-start", "tool-call-end", "final"]);
    expect(trees[0]!.children[0]!.timeline.flatMap((g) => g.rows).some((r) => r.kind === "final" && r.title === "child done")).toBe(true);
  });

  test("the final answer row closes the last iteration, not iteration 0", () => {
    const t = buildRunTrees([
      line(base(root, { kind: "run-started", iter: -1, task: "t", depth: 0 })),
      line(base(root, { kind: "tool-call-start", iter: 0, toolName: "a", args: {} })),
      line(base(root, { kind: "tool-call-start", iter: 2, toolName: "b", args: {} })),
      line(base(root, { kind: "run-completed", iter: -1, status: "success", output: "done", totalTokens: 0, totalCostUsd: 0, durationMs: 1 })),
    ].join("\n"));
    const groups = t[0]!.timeline;
    expect(groups.map((g) => g.iteration)).toEqual([0, 2]);
    expect(groups.at(-1)!.rows.at(-1)).toMatchObject({ kind: "final", title: "done" });
  });

  test("a corrupt line is skipped; empty input yields no runs", () => {
    expect(buildRunTrees("")).toEqual([]);
    expect(buildRunTrees("garbage\n")).toEqual([]);
  });

  test("a failed run reports failed", () => {
    const t = buildRunTrees(line(base(root, { kind: "run-completed", iter: -1, status: "failure", error: "boom", totalTokens: 0, totalCostUsd: 0, durationMs: 1 })));
    expect(t[0]!.status).toBe("failed");
  });
});

describe("export helpers", () => {
  test("exportFilename slugs the name and appends the extension", () => {
    expect(exportFilename("My Chat: v2?", "md")).toBe("my-chat-v2.md");
    expect(exportFilename("", "jsonl")).toBe("chat.jsonl");
  });
  test("urls encode ids", () => {
    expect(exportUrl("http://s", "a/b", "json")).toBe("http://s/api/chat/sessions/a%2Fb/export?format=json");
    expect(traceUrl("http://s", "sid", 5)).toBe("http://s/api/chat/sessions/sid/turns/5/trace");
  });
  test("traceNotFoundMessage distinguishes recent turns from older cleaned-up traces", () => {
    const now = 1_800_000_000_000;
    const recent = traceNotFoundMessage(now - 2_000, now);
    expect(recent).toBe("Trace indexing or unavailable for this turn.");
    expect(recent).not.toContain("cleaned up");

    const old = traceNotFoundMessage(now - RECENT_TRACE_WINDOW_MS - 1_000, now);
    expect(old).toBe("No trace file was found for this turn. It may have been cleaned up.");

    expect(traceNotFoundMessage(undefined, now)).toBe("No trace file was found for this turn. It may have been cleaned up.");
  });
});

describe("transcriptText", () => {
  test("labels speakers and separates turns with a blank line", () => {
    expect(transcriptText([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }])).toBe("**You**: hi\n\n**Assistant**: hello");
    expect(transcriptText([])).toBe("");
  });
});

describe("fetchExport", () => {
  test("uses the server's filename and content type", async () => {
    let seen = "";
    const out = await fetchExport("http://x", "s 1", "md", async (url) => {
      seen = url;
      return new Response("# chat", { headers: { "content-disposition": 'attachment; filename="my-chat.md"', "content-type": "text/markdown" } });
    });
    expect(seen).toBe("http://x/api/chat/sessions/s%201/export?format=md");
    expect(out).toEqual({ ok: true, text: "# chat", filename: "my-chat.md", mime: "text/markdown" });
  });

  test("falls back to chat.<ext>; failures come back as ok: false", async () => {
    const out = await fetchExport("http://x", "s", "json", async () => new Response("{}"));
    expect(out.ok && out.filename).toBe("chat.json");
    expect(await fetchExport("http://x", "s", "md", async () => new Response("", { status: 500 }))).toEqual({ ok: false });
    expect(await fetchExport("http://x", "s", "md", async () => { throw new Error("offline"); })).toEqual({ ok: false });
  });
});

describe("harness rows from a chat turn's tracer JSONL (Notion failure streak, redirect, early stop)", () => {
  const N = "notion/notion-create-pages";
  const r = "RUN";
  const e = (o: Record<string, unknown>) => line({ runId: r, rootRunId: r, timestamp: 1, seq: 0, ...o });
  const text = [
    e({ kind: "run-started", iter: -1, task: "t", model: "m", provider: "p", config: {}, depth: 0 }),
    e({ kind: "tool-call-end", iter: 1, toolName: N, ok: false, error: "Input validation error" }),
    e({ kind: "tool-call-end", iter: 2, toolName: N, ok: false, error: "Input validation error" }),
    e({ kind: "decision-evaluated", iter: 3, decisionType: "tool-failure-redirect", confidence: 0, reason: `"${N}" has failed 2 consecutive times` }),
    e({ kind: "guard-fired", iter: 3, guard: "dispatcher_early_stop", outcome: "block", reason: "dispatcher_early_stop", metadata: { evaluatorReason: "redirect nudge was ignored" } }),
    e({ kind: "run-completed", iter: -1, status: "success", output: "done", totalTokens: 1, totalCostUsd: 0, durationMs: 1 }),
  ].join("\n");

  test("the timeline carries the harness rows, counted under the harness category", () => {
    const rows = buildRunTrees(text)[0]!.timeline.flatMap((g) => g.rows);
    expect(rows.filter((x) => x.category === "harness").map((x) => x.harness?.kind)).toEqual(["failure-streak", "redirect", "early-stop"]);
    expect(countByCategory(rows).harness).toBe(3);
  });
});

describe("parseTurnTraceResponse", () => {
  test("treats HTTP 200 { trace: null, reason: 'no-trace' } JSON as friendly unavailable state without error", async () => {
    const now = 1_800_000_000_000;
    const recentRes = new Response(JSON.stringify({ trace: null, reason: "no-trace" }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    expect(await parseTurnTraceResponse(recentRes, now - 1_000, now)).toEqual({
      kind: "no-trace",
      reason: "Trace indexing or unavailable for this turn.",
    });

    const oldRes = new Response(JSON.stringify({ trace: null, reason: "no-trace" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect(await parseTurnTraceResponse(oldRes, now - RECENT_TRACE_WINDOW_MS - 1_000, now)).toEqual({
      kind: "no-trace",
      reason: "No trace file was found for this turn. It may have been cleaned up.",
    });
  });

  test("preserves 404 fallback, NDJSON parsing, empty NDJSON, and 5xx errors", async () => {
    const now = 1_800_000_000_000;
    expect(await parseTurnTraceResponse(new Response("Not found", { status: 404 }), now - 1_000, now)).toEqual({
      kind: "no-trace",
      reason: "Trace indexing or unavailable for this turn.",
    });

    const ndjsonRes = new Response(jsonl, {
      status: 200,
      headers: { "content-type": "application/x-ndjson; charset=utf-8" },
    });
    const parsed = await parseTurnTraceResponse(ndjsonRes, now, now);
    expect(parsed.kind).toBe("ready");
    if (parsed.kind === "ready") expect(parsed.runs).toHaveLength(1);

    const emptyRes = new Response("", {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    });
    expect(await parseTurnTraceResponse(emptyRes, now, now)).toEqual({ kind: "empty" });

    expect(await parseTurnTraceResponse(new Response("boom", { status: 500 }), now, now)).toEqual({
      kind: "error",
      message: "HTTP 500",
    });
  });
});
