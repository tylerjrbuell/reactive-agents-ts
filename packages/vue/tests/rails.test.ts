/**
 * The durable rails in Vue: `useRun`, `useResumableRun`, `useInteractions`, `useTaskInbox`,
 * `useRunCost`, `useRunSteps`. Mirrors the React hook tests and the Svelte store tests on ui-core's
 * fixture stream (no model, no network). The stream client, the state machine and the requests are
 * ui-core's; these pin that the composables wire them: refs follow the stream, the scope's disposal
 * aborts it, and a server render opens none.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { defineComponent, effectScope, h, ref, watch, type Ref } from "vue";
import * as ui from "@reactive-agents/ui-core";
import { fixtureToSSE, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike, RunState } from "@reactive-agents/ui-core";
import * as vue from "../src/index.js";
import { decideApproval, useInteractions, useResumableRun, useRun, useRunCost, useRunSteps, useTaskInbox } from "../src/index.js";
import { renderToHtml, withDom } from "./render.js";

const ANSWER: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "TextDelta", text: "4", seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: { cost: 0.001, tokensUsed: 10 }, runId: "r1", seq: 2 },
  ],
};
const APPROVAL = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "a.txt" } };
const PAUSED_ON_APPROVAL: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "TextDelta", text: "writing", seq: 1 },
    { _tag: "ApprovalRequested", ...APPROVAL, seq: 2 },
    { _tag: "StreamCompleted", output: "", metadata: {}, runId: "r1", pendingApproval: APPROVAL, seq: 3 },
  ],
};
const QUESTION = { runId: "r2", interactionId: "i1", kind: "choice" as const, prompt: "Which colour?", schema: {} };
const PAUSED_ON_QUESTION: RunFixture = {
  protocolVersion: 1,
  events: [{ _tag: "StreamCompleted", output: "", metadata: {}, runId: "r2", pendingInteraction: QUESTION, seq: 1 }],
};
const RESUMED: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "RunAttached", runId: "r1", status: "streaming", resumeCursor: 3, protocolVersion: 1, seq: 3 },
    { _tag: "TextDelta", text: "resumed", seq: 4 },
    { _tag: "StreamCompleted", output: "resumed answer", metadata: {}, runId: "r1", seq: 5 },
  ],
};
/** What the server sends once the question of {@link PAUSED_ON_QUESTION} is answered. */
const ANSWERED: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "RunAttached", runId: "r2", status: "streaming", resumeCursor: 1, protocolVersion: 1, seq: 1 },
    { _tag: "TextDelta", text: "blue it is", seq: 2 },
    { _tag: "StreamCompleted", output: "blue it is", metadata: {}, runId: "r2", seq: 3 },
  ],
};

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly signal: AbortSignal | null;
}
/** A transport that answers each request with the next response and records what was asked. */
const transport = (...responses: Array<() => Response>): { fetchImpl: FetchLike; calls: Call[] } => {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? null,
    });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (!next) throw new Error("no response scripted");
    return next();
  };
  return { fetchImpl, calls };
};
const sse = (f: RunFixture) => () => fixtureToSSE(f);
const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status });

/** A stream that sends one token and then stays open until the request is aborted. */
const openStream = (): { fetchImpl: FetchLike; signals: AbortSignal[] } => {
  const signals: AbortSignal[] = [];
  const fetchImpl: FetchLike = async (_input, init) => {
    const signal = init?.signal ?? new AbortController().signal;
    signals.push(signal);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`id: 1\ndata: ${JSON.stringify({ _tag: "TextDelta", text: "partial" })}\n\n`));
        signal.addEventListener("abort", () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })));
      },
    });
    return new Response(body, { status: 200 });
  };
  return { fetchImpl, signals };
};

/** A fixture's events on a response the server never closes; `send` writes more events to that same response. */
const heldOpen = (fixture: RunFixture): { response: () => Response; send: (event: RunFixture["events"][number]) => void } => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = ({ seq, ...event }: RunFixture["events"][number]): void =>
    controller?.enqueue(new TextEncoder().encode(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`));
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      fixture.events.forEach(send);
    },
  });
  return { response: () => new Response(body, { status: 200 }), send };
};

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
/** Every state the ref held, in order. */
const record = (state: Readonly<Ref<RunState>>): RunState[] => {
  const seen: RunState[] = [state.value];
  watch(state, (s) => void seen.push(s), { flush: "sync" });
  return seen;
};

describe("useRun", () => {
  test("starts idle, posts the prompt, follows the tokens and ends completed with the run id and cost", async () => {
    const { fetchImpl, calls } = transport(sse(ANSWER));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl });
    expect(state.value.status).toBe("idle");
    const seen = record(state);
    run("2+2", { sessionId: "s1" });
    await settle();
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([["POST", "/api/agent", { prompt: "2+2", sessionId: "s1" }]]);
    expect(seen.map((s) => s.status)).toEqual(["idle", "idle", "streaming", "completed"]);
    expect(seen.map((s) => s.text)).toEqual(["", "", "4", "4"]);
    expect(state.value.output).toBe("4");
    expect(state.value.runId).toBe("r1");
    expect(state.value.cost).toEqual({ tokens: 10, usd: 0.001 });
    expect(state.value.lastSeq).toBe(2);
  });

  test("the state is ui-core's reducer output, event for event", async () => {
    const { fetchImpl } = transport(sse(PAUSED_ON_APPROVAL));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("go");
    await settle();
    const expected = PAUSED_ON_APPROVAL.events.reduce((s, e) => ui.reduceRunState(s, e), ui.initialRunState());
    expect(state.value).toEqual(expected);
  });

  test("objectMode parses the streamed text into state.object", async () => {
    const fixture: RunFixture = {
      protocolVersion: 1,
      events: [
        { _tag: "TextDelta", text: '{"city":"Oslo"', seq: 1 },
        { _tag: "StreamCompleted", output: '{"city":"Oslo"}', metadata: {}, seq: 2 },
      ],
    };
    const { fetchImpl } = transport(sse(fixture));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl, objectMode: true });
    const seen = record(state);
    run("where");
    await settle();
    expect(seen.some((s) => (s.object as { city?: string } | undefined)?.city === "Oslo")).toBe(true);
  });

  test("pauses on an approval gate; decideApproval answers it; reattach from the last seq finishes the run", async () => {
    const { fetchImpl, calls } = transport(sse(PAUSED_ON_APPROVAL), json({ success: true, output: "approved" }), sse(RESUMED));
    const { state, run, reattach } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("write the file");
    await settle();
    expect(state.value.status).toBe("awaiting-approval");
    expect(state.value.pendingApproval).toEqual(APPROVAL);

    const gate = state.value.pendingApproval!;
    const decided = await decideApproval({ endpoint: "/api/approval", runId: gate.runId, gateId: gate.gateId, decision: "approve", fetchImpl });
    expect(decided).toEqual({ success: true, output: "approved" });
    expect(calls[1]?.body).toEqual({ runId: "r1", gateId: "g1", decision: "approve" });

    reattach(gate.runId, state.value.lastSeq);
    await settle();
    expect([calls[2]?.method, calls[2]?.url]).toEqual(["GET", "/api/agent/r1?cursor=3"]);
    expect(state.value.status).toBe("completed");
    expect(state.value.output).toBe("resumed answer");
    expect(state.value.pendingApproval).toBeUndefined();
  });

  test("pauses on a question; respond answers it; the first stream is over, even on a response left open; reattach from the last seq finishes the run", async () => {
    const first = heldOpen(PAUSED_ON_QUESTION);
    const { fetchImpl, calls } = transport(first.response, json({ success: true, output: "answered" }), sse(ANSWERED));
    const { state, run, reattach } = useRun({ endpoint: "/api/agent", fetchImpl });
    const { respond } = useInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    run("pick a colour");
    await settle();
    expect(state.value.status).toBe("awaiting-interaction");
    expect(state.value.pendingInteraction).toEqual(QUESTION);

    const ask = state.value.pendingInteraction!;
    expect(await respond(ask.runId, ask.interactionId, "blue")).toEqual({ success: true, output: "answered" });
    expect(calls[1]?.body).toEqual({ runId: "r2", interactionId: "i1", value: "blue" });

    // The server writes the rest of the run to the response that reported the pause: nobody reads it.
    first.send(ANSWERED.events[1]!);
    first.send(ANSWERED.events[2]!);
    await settle();
    expect(calls).toHaveLength(2);
    expect(state.value.status).toBe("awaiting-interaction");
    expect(state.value.text).toBe("");
    expect(state.value.lastSeq).toBe(1);

    reattach(ask.runId, state.value.lastSeq);
    await settle();
    expect([calls[2]?.method, calls[2]?.url]).toEqual(["GET", "/api/agent/r2?cursor=1"]);
    expect(state.value.status).toBe("completed");
    expect(state.value.output).toBe("blue it is");
    expect(state.value.pendingInteraction).toBeUndefined();
  });

  test("a refused request ends in error with the server's reason", async () => {
    const { fetchImpl } = transport(json({ error: "this model does not accept pictures" }, 422));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("go");
    await settle();
    expect(state.value.status).toBe("error");
    expect(state.value.error).toBe("HTTP 422: this model does not accept pictures");
  });

  test("a stream error event ends in error", async () => {
    const { fetchImpl } = transport(sse({ protocolVersion: 1, events: [{ _tag: "StreamError", cause: "boom", seq: 1 }] }));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("go");
    await settle();
    expect([state.value.status, state.value.error]).toEqual(["error", "boom"]);
  });

  test("cancel aborts the request and marks the run cancelled", async () => {
    const { fetchImpl, signals } = openStream();
    const { state, run, cancel } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("go");
    await settle();
    expect(state.value.text).toBe("partial");
    cancel();
    expect(signals[0]?.aborted).toBe(true);
    await settle();
    expect(state.value.status).toBe("cancelled");
    expect(state.value.text).toBe("partial");
  });

  test("a cancelled stream's late completion does not undo the cancel", async () => {
    // A transport that ignores the abort signal and delivers a buffered event after cancel().
    let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (feed = c) });
    const send = (seq: number, event: Record<string, unknown>) =>
      feed?.enqueue(new TextEncoder().encode(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`));
    const { state, run, cancel } = useRun({ endpoint: "/api/agent", fetchImpl: async () => new Response(body, { status: 200 }) });
    run("go");
    await settle();
    send(1, { _tag: "TextDelta", text: "partial" });
    await settle();
    cancel();
    send(2, { _tag: "StreamCompleted", output: "late", metadata: {}, runId: "r0" });
    await settle();
    expect([state.value.status, state.value.text, state.value.output]).toEqual(["cancelled", "partial", undefined]);
  });

  test("a second run aborts the first, and the first stream's late events never reach the state", async () => {
    const first = openStream();
    const second = transport(sse(ANSWER));
    let n = 0;
    const fetchImpl: FetchLike = (input, init) => (n++ === 0 ? first.fetchImpl(input, init) : second.fetchImpl(input, init));
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl });
    run("one");
    await settle();
    const seen = record(state);
    run("two");
    await settle();
    expect(first.signals[0]?.aborted).toBe(true);
    expect(state.value.status).toBe("completed");
    expect(state.value.output).toBe("4");
    expect(seen.slice(1).some((s) => s.status === "cancelled" || s.text === "partial")).toBe(false);
  });

  test("disposing the scope aborts the stream and stops the state", async () => {
    const { fetchImpl, signals } = openStream();
    const scope = effectScope();
    const rail = scope.run(() => useRun({ endpoint: "/api/agent", fetchImpl, auto: { prompt: "go" } }))!;
    await settle();
    expect(rail.state.value.status).toBe("streaming");
    expect(signals[0]?.aborted).toBe(false);
    const before = rail.state.value;
    scope.stop();
    expect(signals[0]?.aborted).toBe(true);
    await settle();
    expect(rail.state.value).toBe(before);
  });

  test("the returned state ref is read-only", () => {
    const { state } = useRun({ endpoint: "/api/agent", fetchImpl: transport(sse(ANSWER)).fetchImpl });
    const before = state.value;
    const warn = console.warn;
    console.warn = () => {};
    try {
      Reflect.set(state, "value", { ...before, status: "error" });
    } finally {
      console.warn = warn;
    }
    expect(state.value).toBe(before);
  });
});

describe("useRun in a component", () => {
  const host = (fetchImpl: FetchLike, seen: { state?: Readonly<Ref<RunState>> }) =>
    defineComponent({
      setup() {
        const { state } = useRun({ endpoint: "/api/agent", fetchImpl, auto: { prompt: "go" } });
        seen.state = state;
        return () => h("p", { "data-status": state.value.status }, state.value.text);
      },
    });

  test("auto starts after mount and the template follows the state; unmount aborts", async () => {
    await withDom(async (mount) => {
      const { fetchImpl, signals } = openStream();
      const m = mount(host(fetchImpl, {}));
      await settle();
      await m.flush();
      const p = m.root.querySelector("p");
      expect(p?.getAttribute("data-status")).toBe("streaming");
      expect(p?.textContent).toBe("partial");
      m.unmount();
      expect(signals[0]?.aborted).toBe(true);
    });
  });

  test("a server render opens no stream and shows the idle state", async () => {
    const { fetchImpl, calls } = transport(sse(ANSWER));
    const html = await renderToHtml(host(fetchImpl, {}));
    await settle();
    expect(calls).toEqual([]);
    expect(html).toContain('data-status="idle"');
  });
});

describe("useResumableRun", () => {
  test("after a reload: reattaches with the stored run id and cursor, replays and completes", async () => {
    const { fetchImpl, calls } = transport(sse(RESUMED));
    const { state } = useResumableRun({ endpoint: "/api/agent/", runId: "r1", cursor: 3, fetchImpl });
    await settle();
    expect(calls.map((c) => [c.method, c.url])).toEqual([["GET", "/api/agent/r1?cursor=3"]]);
    expect(state.value.status).toBe("completed");
    expect(state.value.runId).toBe("r1");
    expect(state.value.text).toBe("resumed");
    expect(state.value.output).toBe("resumed answer");
    expect(state.value.lastSeq).toBe(5);
  });

  test("a run still waiting on a question comes back as awaiting-interaction", async () => {
    const waiting: RunFixture = {
      protocolVersion: 1,
      events: [
        { _tag: "RunAttached", runId: "r2", status: "awaiting-interaction", resumeCursor: 0, protocolVersion: 1, seq: 1 },
        { _tag: "StreamCompleted", output: "", metadata: {}, runId: "r2", pendingInteraction: QUESTION, seq: 2 },
      ],
    };
    const { state } = useResumableRun({ endpoint: "/api/agent", runId: "r2", fetchImpl: transport(sse(waiting)).fetchImpl });
    await settle();
    expect(state.value.status).toBe("awaiting-interaction");
    expect(state.value.pendingInteraction).toEqual(QUESTION);
  });
});

describe("useInteractions", () => {
  test("respond posts { runId, interactionId, value }, with pending true while it is out", async () => {
    const run = transport(sse(PAUSED_ON_QUESTION));
    const { state, run: start } = useRun({ endpoint: "/api/agent", fetchImpl: run.fetchImpl });
    start("pick");
    await settle();
    const ask = state.value.pendingInteraction!;
    expect(state.value.status).toBe("awaiting-interaction");

    let release: (r: Response) => void = () => {};
    const calls: unknown[] = [];
    const fetchImpl: FetchLike = (input, init) => {
      calls.push([String(input), init?.method, JSON.parse(String(init?.body))]);
      return new Promise<Response>((r) => (release = r));
    };
    const { respond, pending, error } = useInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    expect(pending.value).toBe(false);
    const answer = respond(ask.runId, ask.interactionId, "blue");
    expect(pending.value).toBe(true);
    release(new Response(JSON.stringify({ success: true, output: "done" }), { status: 200 }));
    expect(await answer).toEqual({ success: true, output: "done" });
    expect(calls).toEqual([["/api/interaction", "POST", { runId: "r2", interactionId: "i1", value: "blue" }]]);
    expect(pending.value).toBe(false);
    expect(error.value).toBeNull();
  });

  test("a failed answer resolves { success: false }, sets error, and the next try clears it", async () => {
    const { fetchImpl } = transport(json({}, 500), json({ success: true, output: "ok" }));
    const { respond, pending, error } = useInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    expect(await respond("r2", "i1", "blue")).toEqual({ success: false, output: "" });
    expect(error.value).toBe("HTTP 500");
    expect(pending.value).toBe(false);
    expect(await respond("r2", "i1", "blue")).toEqual({ success: true, output: "ok" });
    expect(error.value).toBeNull();
  });

  test("the request is ui-core's: the package re-exports the same functions", () => {
    expect(vue.respondToInteraction).toBe(ui.respondToInteraction);
    expect(vue.decideApproval).toBe(ui.decideApproval);
  });
});

describe("useTaskInbox", () => {
  const RUNS = [
    { runId: "r1", task: "research part", status: "awaiting-interaction", updatedAt: 2 },
    { runId: "r2", task: "summarize", status: "completed", updatedAt: 1 },
  ];

  test("fetches the runs at start; a failed refresh keeps the list and sets error", async () => {
    const { fetchImpl, calls } = transport(json(RUNS), json({}, 503));
    const { runs, loading, error, refresh } = useTaskInbox({ endpoint: "/api/inbox", fetchImpl });
    expect(loading.value).toBe(true);
    await settle();
    expect(calls.map((c) => [c.method, c.url])).toEqual([["GET", "/api/inbox"]]);
    expect(runs.value).toEqual(RUNS);
    expect(loading.value).toBe(false);
    refresh();
    await settle();
    expect(error.value).toBe("HTTP 503");
    expect(runs.value).toEqual(RUNS);
  });

  test("pollMs refreshes on a timer that stops with the scope", async () => {
    const { fetchImpl, calls } = transport(json(RUNS));
    const scope = effectScope();
    scope.run(() => useTaskInbox({ endpoint: "/api/inbox", fetchImpl, pollMs: 10 }));
    await settle(45);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    scope.stop();
    await settle(15);
    const after = calls.length;
    await settle(40);
    expect(calls.length).toBe(after);
  });

  test("a server render fetches nothing", async () => {
    const { fetchImpl, calls } = transport(json(RUNS));
    const html = await renderToHtml(
      defineComponent({
        setup() {
          const { runs } = useTaskInbox({ endpoint: "/api/inbox", fetchImpl, pollMs: 5 });
          return () => h("p", String(runs.value.length));
        },
      }),
    );
    await settle();
    expect(calls).toEqual([]);
    expect(html).toBe("<p>0</p>");
  });
});

describe("useRunCost and useRunSteps", () => {
  const withEvents = (events: RunFixture["events"]): RunState => events.reduce((s, e) => ui.reduceRunState(s, e), ui.initialRunState());
  const TOOLED = withEvents([
    { _tag: "ToolCallStarted", toolName: "web-search", callId: "c1", seq: 1 },
    { _tag: "ToolCallCompleted", toolName: "web-search", callId: "c1", durationMs: 120, success: true, seq: 2 },
    { _tag: "CostDelta", tokens: 42, usd: 0.01, seq: 3 },
  ]);

  test("follow a state ref, and equal ui-core's runCost and runSteps", () => {
    const state = ref<RunState>(ui.initialRunState());
    const cost = useRunCost(state);
    const steps = useRunSteps(state);
    expect(cost.value).toEqual({ tokens: 0, usd: 0 });
    expect(steps.value).toEqual([]);
    state.value = TOOLED;
    expect(cost.value).toEqual({ tokens: 42, usd: 0.01 });
    expect(steps.value).toEqual(ui.runSteps(TOOLED));
    expect(steps.value).toEqual([{ kind: "tool", label: "✓ web-search", seq: 2, durationMs: 120, success: true }]);
  });

  test("take the ref from useRun, a getter, or a plain state", async () => {
    const { state, run } = useRun({ endpoint: "/api/agent", fetchImpl: transport(sse(ANSWER)).fetchImpl });
    const cost = useRunCost(state);
    run("2+2");
    await settle();
    expect(cost.value).toEqual({ tokens: 10, usd: 0.001 });
    expect(useRunCost(() => TOOLED).value.tokens).toBe(42);
    expect(useRunSteps(TOOLED).value.length).toBe(1);
  });
});

describe("parity with @reactive-agents/react", () => {
  const reactIndex = readFileSync(join(import.meta.dir, "../../react/src/index.ts"), "utf8");
  const reactHooks = [...new Set([...reactIndex.matchAll(/\b(use[A-Z][A-Za-z]+)\b(?=[^"']*from "\.\/hooks\/)/g)].map((m) => m[1] ?? ""))].sort();
  const exported = vue as Record<string, unknown>;

  test("every hook the React root exports has a Vue composable of the same name", () => {
    expect(reactHooks).toEqual(["useAgent", "useAgentStream", "useInteractions", "useResumableRun", "useRun", "useRunCost", "useRunSteps", "useTaskInbox"]);
    expect(reactHooks.filter((name) => typeof exported[name] !== "function")).toEqual([]);
  });

  test("the rails return the React hooks' fields", () => {
    const fetchImpl = transport(json([])).fetchImpl;
    const scope = effectScope();
    scope.run(() => {
      expect(Object.keys(useRun({ endpoint: "/e", fetchImpl })).sort()).toEqual(["cancel", "reattach", "run", "state", "steer"]);
      expect(Object.keys(useInteractions({ interactionEndpoint: "/i", fetchImpl })).sort()).toEqual(["error", "pending", "respond"]);
      expect(Object.keys(useTaskInbox({ endpoint: "/inbox", fetchImpl })).sort()).toEqual(["error", "loading", "refresh", "runs"]);
    });
    scope.stop();
  });

  test("the React hook files name the same option fields the Vue composables take", () => {
    const fieldsOf = (path: string, iface: string): string[] => {
      const src = readFileSync(join(import.meta.dir, path), "utf8");
      const block = new RegExp(`export interface ${iface} \\{([^]*?)\\n\\}`).exec(src)?.[1] ?? "";
      return [...block.matchAll(/^\s*readonly (\w+)\??:/gm)].map((m) => m[1] ?? "").sort();
    };
    for (const [file, iface] of [
      ["use-run", "UseRunOptions"],
      ["use-run", "UseRunReturn"],
      ["use-resumable-run", "UseResumableRunOptions"],
      ["use-interactions", "UseInteractionsOptions"],
      ["use-interactions", "UseInteractionsReturn"],
      ["use-task-inbox", "UseTaskInboxOptions"],
      ["use-task-inbox", "UseTaskInboxReturn"],
    ] as const) {
      const react = fieldsOf(`../../react/src/hooks/${file}.ts`, iface);
      expect(react.length, iface).toBeGreaterThan(0);
      expect(fieldsOf(`../src/${file}.ts`, iface), iface).toEqual(react);
    }
  });
});
