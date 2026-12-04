// Steering messages in the chat: chip state (queued -> applied), what a finished turn leaves for the
// next turn (order), the stream reads, and the live turn's steering rows.
// Run: bun run repo test apps/cortex/ui/src/lib/chat-steering.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import {
  chipApplied,
  chipLabel,
  chipQueued,
  EMPTY_STEERING,
  followUpPlan,
  followUpText,
  rowsAfter,
  steerAnswerOf,
  steerOrPark,
  steeringAfter,
  steeringSignalOf,
  type SteerAnswer,
} from "./chat-steering.js";
import { hydrateTurn, type ChatTurn } from "./stores/chat-store.js";
import { streamAssistantTurn } from "./stores/chat-stream.js";
import type { SteeringSignal } from "./chat-steering.js";

describe("steering chips", () => {
  it("a message is Queued, then Applied at the iteration the stream names", () => {
    let s = chipQueued(EMPTY_STEERING, "a", "also check b");
    expect(s.chips.map(chipLabel)).toEqual(["Queued"]);
    s = chipApplied(s, "a", 3);
    expect(s.chips.map(chipLabel)).toEqual(["Applied at iteration 3"]);
    expect(s.chips[0]?.text).toBe("also check b");
  });

  it("keeps messages in the order they were sent and ignores a repeated id", () => {
    let s = chipQueued(EMPTY_STEERING, "a", "one");
    s = chipQueued(s, "b", "two");
    s = chipQueued(s, "a", "one again");
    expect(s.chips.map((c) => c.text)).toEqual(["one", "two"]);
    s = chipApplied(s, "b", 2);
    expect(s.chips.map(chipLabel)).toEqual(["Queued", "Applied at iteration 2"]);
  });

  it("an applied message this page never queued (a re-attached turn) is shown only when its text is known", () => {
    expect(chipApplied(EMPTY_STEERING, "z", 4).chips).toEqual([]);
    expect(chipApplied(EMPTY_STEERING, "z", 4, "from before").chips.map(chipLabel)).toEqual(["Applied at iteration 4"]);
  });
});

describe("a steer answer that arrives after its turn ended", () => {
  it("adds no chip: the end already settled the message", () => {
    const sentDuring = EMPTY_STEERING.ended;
    const ended = steeringAfter(EMPTY_STEERING, { kind: "ended", unconsumed: ["late"] });
    expect(chipQueued(ended, "a", "late", sentDuring).chips).toEqual([]);
    expect(chipQueued(ended, "a", "late", ended.ended).chips.map(chipLabel)).toEqual(["Queued"]); // a request of the next turn still gets its chip
  });
});

describe("the run a steer request names", () => {
  it("is read from the stream's ChatRunStarted, kept for the live turn and dropped when it ends", () => {
    const signal = steeringSignalOf({ _tag: "ChatRunStarted", runId: "run-9" });
    expect(signal).toEqual({ kind: "run", runId: "run-9" });
    const live = steeringAfter(EMPTY_STEERING, signal!);
    expect(live.runId).toBe("run-9");
    expect(steeringAfter(live, { kind: "ended", unconsumed: [] }).runId).toBeUndefined();
    expect(steeringSignalOf({ _tag: "ChatRunStarted", runId: "" })).toBeNull();
  });
});

describe("followUpPlan", () => {
  it("sends a parked slash command first and alone; the unapplied steering waits for the turn after", () => {
    expect(followUpPlan(["also check b"], "/clear")).toEqual({ send: "/clear", keep: ["also check b"] });
    expect(followUpPlan(["one"], "  /btw what is x ")).toEqual({ send: "/btw what is x", keep: ["one"] });
  });
  it("any other parked text still goes out as one turn behind the steering", () => {
    expect(followUpPlan(["one"], "parked")).toEqual({ send: "one\nparked", keep: [] });
    expect(followUpPlan([], null)).toEqual({ send: null, keep: [] });
  });
});

describe("what a finished turn leaves for the next one", () => {
  it("the turn's end clears the chips and keeps the unapplied messages in send order", () => {
    let s = chipQueued(EMPTY_STEERING, "a", "one");
    s = chipQueued(s, "b", "two");
    s = steeringAfter(s, { kind: "ended", unconsumed: ["one", "two"] });
    expect(s.chips).toEqual([]);
    expect(s.unconsumed).toEqual(["one", "two"]);
  });

  it("the next turn's text is the unapplied messages in order, ahead of anything already parked", () => {
    expect(followUpText(["one", "two"], null)).toBe("one\ntwo");
    expect(followUpText(["one", "two"], "parked")).toBe("one\ntwo\nparked");
    expect(followUpText([], "parked")).toBe("parked");
    expect(followUpText([], null)).toBeNull();
  });
});

describe("reading the stream", () => {
  it("SteeringApplied carries the id, the iteration and, from the server, the text", () => {
    expect(steeringSignalOf({ _tag: "SteeringApplied", id: "a", iteration: 3, text: "hi" })).toEqual({ kind: "applied", id: "a", iteration: 3, text: "hi" });
    expect(steeringSignalOf({ _tag: "SteeringApplied", id: "a", iteration: 3 })).toEqual({ kind: "applied", id: "a", iteration: 3 });
    expect(steeringSignalOf({ _tag: "SteeringApplied", id: 5 })).toBeNull();
  });

  it("a turn's last event reports what it did not apply, oldest first, and an empty one reports none", () => {
    const left = [{ id: "a", text: "one", queuedAt: 1 }, { id: "b", text: "two", queuedAt: 2 }];
    expect(steeringSignalOf({ _tag: "StreamCompleted", output: "x", unconsumedSteering: left })).toEqual({ kind: "ended", unconsumed: ["one", "two"] });
    expect(steeringSignalOf({ _tag: "StreamCancelled", reason: "user", unconsumedSteering: left })).toEqual({ kind: "ended", unconsumed: ["one", "two"] });
    expect(steeringSignalOf({ _tag: "StreamCompleted", output: "x" })).toEqual({ kind: "ended", unconsumed: [] });
    expect(steeringSignalOf({ _tag: "TextDelta", text: "x" })).toBeNull();
  });

  it("a receipt reads as accepted or as a named refusal with words, and an unreachable server is its own reason", () => {
    expect(steerAnswerOf({ accepted: true, id: "s1" })).toEqual({ ok: true, id: "s1" });
    expect(steerAnswerOf({ accepted: false, reason: "no-live-run" })).toMatchObject({ ok: false, reason: "no-live-run" });
    expect(steerAnswerOf({ accepted: false, reason: "too-long" })).toMatchObject({ ok: false, reason: "too-long" });
    expect(steerAnswerOf({ accepted: false, reason: "unreachable" })).toEqual({ ok: false, reason: "unreachable", message: "The server did not answer" });
  });

  it("rows keep applied messages in order and drop a repeat", () => {
    const a: SteeringSignal = { kind: "applied", id: "a", iteration: 2, text: "one" };
    const rows = rowsAfter(rowsAfter([], a), { kind: "applied", id: "b", iteration: 3 });
    expect(rows).toEqual([{ id: "a", iteration: 2, text: "one" }, { id: "b", iteration: 3 }]);
    expect(rowsAfter(rows, a)).toBe(rows);
    expect(rowsAfter(rows, { kind: "ended", unconsumed: [] })).toBe(rows);
  });
});

describe("Enter while a turn runs", () => {
  const ports = (answer: SteerAnswer) => {
    const log: string[] = [];
    return {
      log,
      ports: {
        steer: async (t: string) => (log.push(`steer:${t}`), answer),
        park: (t: string) => void log.push(`park:${t}`),
        restore: (t: string) => void log.push(`restore:${t}`),
        refuse: (m: string) => void log.push(`refuse:${m}`),
      },
    };
  };

  it("an accepted message becomes a chip: nothing parked, nothing restored", async () => {
    const { log, ports: p } = ports({ ok: true, id: "a" });
    await steerOrPark("go", p);
    expect(log).toEqual(["steer:go"]);
  });

  it("no live turn any more: the text is parked and goes out as a new turn", async () => {
    const { log, ports: p } = ports({ ok: false, reason: "no-live-run", message: "none" });
    await steerOrPark("go", p);
    expect(log).toEqual(["steer:go", "park:go"]);
  });

  it("a refusal retrying cannot fix puts the text back with the reason", async () => {
    const { log, ports: p } = ports({ ok: false, reason: "queue-full", message: "Too many" });
    await steerOrPark("go", p);
    expect(log).toEqual(["steer:go", "restore:go", "refuse:Too many"]);
  });
});

describe("a live turn's steering rows", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function run(frames: unknown[]): Promise<{ turn: ChatTurn; signals: SteeringSignal[] }> {
    const enc = new TextEncoder();
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
              c.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: (): void => {} },
    );
    let turns: ChatTurn[] = [{ id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 0, streaming: true }];
    const signals: SteeringSignal[] = [];
    await streamAssistantTurn({
      endpoint: "http://x/stream", body: {}, signal: new AbortController().signal, assistantTurnId: 1,
      apply: (f) => { turns = f(turns); },
      onSteering: (s) => signals.push(s),
    });
    return { turn: turns[0]!, signals };
  }

  const done = (extra: Record<string, unknown> = {}) => ({ _tag: "StreamCompleted", output: "ok", success: true, metadata: { tokensUsed: 1 }, ...extra });

  it("an applied message is a row on the turn and reaches the host; the end reports what was left", async () => {
    const { turn, signals } = await run([
      { _tag: "TextDelta", text: "working" },
      { _tag: "SteeringApplied", id: "a", iteration: 2, text: "also check b" },
      done({ unconsumedSteering: [{ id: "b", text: "late one", queuedAt: 9 }] }),
    ]);
    expect(turn.steering).toEqual([{ id: "a", iteration: 2, text: "also check b" }]);
    expect(signals).toEqual([
      { kind: "applied", id: "a", iteration: 2, text: "also check b" },
      { kind: "ended", unconsumed: ["late one"] },
    ]);
  });

  it("a turn nobody steered carries no steering rows", async () => {
    expect((await run([done()])).turn.steering).toBeUndefined();
  });

  it("the stored trace's steering rows come back on the reloaded turn", () => {
    const row = { id: 7, role: "assistant" as const, content: "ok", tokensUsed: 1, ts: 5, trace: { steering: [{ id: "a", iteration: 2, text: "x" }] } };
    expect(hydrateTurn(row).steering).toEqual([{ id: "a", iteration: 2, text: "x" }]);
    expect(hydrateTurn({ ...row, trace: { steering: [] } }).steering).toBeUndefined();
  });
});
