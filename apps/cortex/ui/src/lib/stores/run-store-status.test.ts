import { describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { createRunStore, deriveStatus, isRunSettled, runStatusOfSummary, type CortexLiveMsg } from "./run-store.js";

const msg = (type: string, payload: Record<string, unknown> = {}): CortexLiveMsg => ({ ts: 1, agentId: "a", runId: "r", type, payload });

describe("run view status (B3)", () => {
  it("a stopped run row reads stopped, not completed", () => {
    expect(runStatusOfSummary("stopped")).toBe("stopped");
    expect(runStatusOfSummary("live")).toBe("live");
    expect(runStatusOfSummary("completed")).toBe("completed");
    expect(runStatusOfSummary("failed")).toBe("failed");
  });

  it("ExecutionCancelled, the desk Stop (AgentStopped) and Terminate (AgentTerminated) stop a live run", () => {
    expect(deriveStatus("live", msg("ExecutionCancelled"))).toBe("stopped");
    expect(deriveStatus("live", msg("AgentStopped", { reason: "stop() requested" }))).toBe("stopped");
    expect(deriveStatus("live", msg("AgentTerminated"))).toBe("stopped");
  });

  it("a stopped run that then reports a failure or a debrief stays stopped", () => {
    expect(deriveStatus("stopped", msg("TaskFailed"))).toBe("stopped");
    expect(deriveStatus("stopped", msg("AgentCompleted", { success: false }))).toBe("stopped");
    expect(deriveStatus("stopped", msg("DebriefCompleted"))).toBe("stopped");
    expect(deriveStatus("stopped", msg("AgentResumed"))).toBe("stopped");
  });

  it("keeps the existing transitions", () => {
    expect(deriveStatus("live", msg("AgentCompleted", { success: false }))).toBe("failed");
    expect(deriveStatus("live", msg("AgentCompleted", {}))).toBe("completed");
    expect(deriveStatus("failed", msg("DebriefCompleted"))).toBe("failed");
    expect(deriveStatus("loading", msg("ReasoningIterationProgress"))).toBe("live");
  });

  it("AgentAborted ends a live run (an output guardrail block sends no AgentCompleted)", () => {
    expect(deriveStatus("live", msg("AgentAborted", { causeClass: "failure" }))).toBe("failed");
    expect(deriveStatus("live", msg("AgentAborted", { causeClass: "interrupt", reason: "user-stop" }))).toBe("stopped");
    expect(deriveStatus("completed", msg("AgentAborted", { causeClass: "failure" }))).toBe("completed");
  });

  it("a guardrail abort reads blocked, and blocked is settled and sticky", () => {
    expect(deriveStatus("live", msg("AgentAborted", { causeClass: "failure", reason: "guardrail" }))).toBe("blocked");
    expect(deriveStatus("blocked", msg("AgentCompleted", { success: false }))).toBe("blocked");
    expect(deriveStatus("blocked", msg("TaskFailed"))).toBe("blocked");
    expect(isRunSettled("blocked")).toBe(true);
  });

  it("stopped is settled", () => {
    expect(isRunSettled("stopped")).toBe(true);
    expect(isRunSettled("paused")).toBe(false);
  });
});

describe("run view status: held at a human gate", () => {
  it("RunPaused reads awaiting, not live; the resumed segment is live again", () => {
    expect(deriveStatus("live", msg("RunPaused", { gate: "interaction" }))).toBe("awaiting-interaction");
    expect(deriveStatus("live", msg("RunPaused", { gate: "approval" }))).toBe("awaiting-approval");
    expect(deriveStatus("awaiting-approval", msg("AgentStarted"))).toBe("live");
    expect(deriveStatus("completed", msg("RunPaused", { gate: "approval" }))).toBe("completed");
  });

  it("a stored awaiting row opens as awaiting, and is not settled", () => {
    expect(runStatusOfSummary("awaiting-interaction")).toBe("awaiting-interaction");
    expect(isRunSettled("awaiting-interaction")).toBe(false);
  });
});

describe("run view status: a run the user stopped", () => {
  it("AgentCompleted success:false with a user-stop record reads stopped; a loop stop reads failed", () => {
    expect(deriveStatus("live", msg("AgentCompleted", { success: false, stop: { kind: "user-paused" } }))).toBe("stopped");
    expect(deriveStatus("live", msg("AgentCompleted", { success: false, stop: { kind: "loop" } }))).toBe("failed");
  });
});

describe("run store: missing run (404)", () => {
  const mockFetch = (status: number, body: string): typeof fetch =>
    Object.assign(async () => new Response(body, { status }), { preconnect: () => {} });

  it("sets notFound on 404 and leaves it undefined on 500", async () => {
    const missing = createRunStore("missing-id", { fetchImpl: mockFetch(404, "Not found") });
    await new Promise((r) => setTimeout(r, 10));
    expect(get(missing).status).toBe("failed");
    expect(get(missing).notFound).toBe(true);
    missing.destroy();

    const errored = createRunStore("error-id", { fetchImpl: mockFetch(500, "Server error") });
    await new Promise((r) => setTimeout(r, 10));
    expect(get(errored).status).toBe("failed");
    expect(get(errored).notFound).toBeUndefined();
    errored.destroy();
  });
});
