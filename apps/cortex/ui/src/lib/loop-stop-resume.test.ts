/** Cortex's own side of Continue: the hint wording and the route clients. The pure rules are pinned in ui-core `resume-rules.test.ts`. */
import { describe, expect, it } from "bun:test";
import type { ContinueTurn, ResumableRunWire, StopWire } from "@reactive-agents/ui-core";
import {
  continueChatRun,
  startChatContinue,
  continueDeskRun,
  continuedRunPath,
  fetchChatResumable,
  fetchLoopStoppedRuns,
  loopStopHint,
  type LoopStoppedRunWire,
} from "./loop-stop-resume.js";

const stop = (over: Partial<StopWire> = {}): StopWire => ({
  reason: "loop_detected:repeat",
  repeatedTool: "web-search",
  toolsDone: [{ tool: "web-search", calls: 3 }, { tool: "file-read", calls: 1 }],
  unfinished: ["write report", "send summary"],
  iteration: 7,
  ...over,
});
const run = (over: Partial<ResumableRunWire> = {}): ResumableRunWire => ({ runId: "d1", task: "t", updatedAt: 1, status: "stopped", kind: "loop", stop: stop(), ...over });

describe("loopStopHint for a reply the person stopped", () => {
  const stopped: ContinueTurn = { role: "assistant", runFailed: { ending: "partial", interruptedBy: "user" } };
  it("points at Durable runs when there is no saved run to continue", () => {
    expect(loopStopHint([stopped], false, undefined, true)).toContain("Durable runs with /durable");
    expect(loopStopHint([stopped], false, undefined, false)).toBeUndefined();
    expect(loopStopHint([stopped], false, run(), true)).toBeUndefined();
  });

  it("the no-saved-run hint says paused for a Paused turn", () => {
    const paused: ContinueTurn = { role: "assistant", runFailed: { ending: "interrupted", interruptedBy: "user", userInterrupt: "pause" } };
    expect(loopStopHint([paused], false, undefined, true)).toContain("You paused this reply");
    expect(loopStopHint([stopped], false, undefined, true)).toContain("You stopped this reply");
  });
});

describe("loopStopHint", () => {
  const loopTurn: ContinueTurn = { role: "assistant", runFailed: { ending: "failed", terminatedBy: "loop_detected:repeat" } };

  it("points at Durable execution when a loop-stopped turn has nothing to continue", () => {
    expect(loopStopHint([loopTurn], false, undefined, true)).toContain("Durable runs with /durable");
  });

  it("stays quiet while looking up, when Continue is offered, mid-turn, or for a non-loop ending", () => {
    expect(loopStopHint([loopTurn], false, undefined, false)).toBeUndefined();
    expect(loopStopHint([loopTurn], false, run(), true)).toBeUndefined();
    expect(loopStopHint([loopTurn], true, undefined, true)).toBeUndefined();
    expect(loopStopHint([{ role: "assistant", runFailed: { ending: "failed", terminatedBy: "max_iterations" } }], false, undefined, true)).toBeUndefined();
  });
});

describe("clients", () => {
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

  it("reads a session's stopped runs, and an empty list on any failure", async () => {
    expect(await fetchChatResumable("s 1", reply(200, { runs: [run()] }))).toHaveLength(1);
    expect(await fetchChatResumable("s1", reply(404, { error: "no" }))).toEqual([]);
    expect(await fetchChatResumable("s1", async () => { throw new Error("down"); })).toEqual([]);
  });

  it("reads the interrupted desk runs with their kind and status", async () => {
    const row: LoopStoppedRunWire = { runId: "r1", agentId: "a", name: null, startedAt: 1, durableRunId: "d1", checkpointIteration: 2, updatedAt: 3, status: "paused", kind: "user-paused" };
    expect(await fetchLoopStoppedRuns(reply(200, { runs: [row] }))).toEqual([row]);
    expect(await fetchLoopStoppedRuns(reply(500, {}))).toEqual([]);
  });

  it("posts the note and grant to the chat route and reports a run that stopped again", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const out = await continueChatRun("s 1", "d/1", { note: "go on", extraIterations: 20 }, async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ reply: "x", success: false, resumable: true }), { status: 200 });
    });
    expect(out).toEqual({ ok: true, success: false, resumable: true });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/resume/d%2F1");
    expect(seen[0]!.body).toEqual({ note: "go on", extraIterations: 20 });
  });

  it("starts a live Continue on the /start route and reports a refusal in the server's words", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const ok = await startChatContinue("s 1", "d/1", { note: "go on" }, async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ started: true, message: "Continue: go on" }), { status: 200 });
    });
    expect(ok).toEqual({ ok: true });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/resume/d%2F1/start");
    expect(seen[0]!.body).toEqual({ note: "go on" });
    expect(await startChatContinue("s", "r", {}, reply(409, { error: "busy" }))).toEqual({ ok: false, status: 409, error: "busy" });
    expect(await startChatContinue("s", "r", {}, async () => { throw new Error("offline"); })).toEqual({ ok: false, status: 0, error: "offline" });
  });

  it("returns the server's plain reason for a refusal and the failure text for a network error", async () => {
    expect(await continueChatRun("s", "r", {}, reply(409, { error: "Send a new message instead." }))).toEqual({ ok: false, status: 409, error: "Send a new message instead." });
    expect(await continueDeskRun("r", {}, async () => { throw new Error("offline"); })).toEqual({ ok: false, status: 0, error: "offline" });
    expect(await continueDeskRun("r1", {}, reply(200, { agentId: "a", runId: "r1" }))).toEqual({ ok: true, success: true, resumable: false, runId: "r1" });
  });

  it("a desk Continue hands back the NEW run's id and its page; a chat answer has none", async () => {
    const out = await continueDeskRun("parent", {}, reply(200, { agentId: "a", runId: "parent-cont-0a1b2c3d" }));
    expect(out.ok && out.runId).toBe("parent-cont-0a1b2c3d");
    expect(continuedRunPath(out.ok ? out.runId : undefined)).toBe("/run/parent-cont-0a1b2c3d");
    expect(continuedRunPath(undefined)).toBeUndefined();
    expect(continuedRunPath("")).toBeUndefined();
    const chat = await continueChatRun("s", "r", {}, reply(200, { reply: "ok", success: true, resumable: false }));
    expect(chat).toEqual({ ok: true, success: true, resumable: false });
  });
});
