import { describe, expect, test } from "bun:test";
import { resumeOnBareContinue, type ResumeOffer } from "./chat-resume-offer.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const offer: ResumeOffer = { sessionId: "s1", runId: "run-9", kind: "user-paused" };

function harness() {
  const calls: { sessionId: string; runId: string; body: object }[] = [];
  return { calls, resume: async (sessionId: string, runId: string, body: object) => { calls.push({ sessionId, runId, body }); return { ok: true as const }; } };
}

describe("resumeOnBareContinue", () => {
  test("a bare 'continue' with a resumable turn resumes that same run and reports it handled (no new user turn)", async () => {
    const h = harness();
    expect(await resumeOnBareContinue("Continue", offer, h.resume)).toBe(true);
    expect(h.calls).toEqual([{ sessionId: "s1", runId: "run-9", body: {} }]);
  });

  test("a real message, or no resumable turn, is left for a normal send", async () => {
    const h = harness();
    expect(await resumeOnBareContinue("continue the report with section 3", offer, h.resume)).toBe(false);
    expect(await resumeOnBareContinue("continue", undefined, h.resume)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("a refused resume is still handled (the error is shown), not sent as a fresh turn", async () => {
    const errors: string[] = [];
    const handled = await resumeOnBareContinue("resume", offer, async () => ({ ok: false as const, error: "no saved run" }), (e) => errors.push(e));
    expect(handled).toBe(true);
    expect(errors).toEqual(["no saved run"]);
  });

  test("ChatPanel's send path calls it before posting a user turn", () => {
    const src = readFileSync(join(import.meta.dir, "../components/ChatPanel.svelte"), "utf8");
    // One guard line: the resume check decides before the normal dispatch posts a user turn.
    expect(src).toMatch(/resumeOnBareContinue\(text\).*await dispatch\(text\);/);
  });
});
