import { describe, expect, test } from "bun:test";
import { isResumeIntent, resumeOfferOf } from "./resume-offer.js";
import type { RunStopKind } from "./run-stop.js";

describe("resumeOfferOf: what a stopped turn offers, by why it stopped", () => {
  test("a turn the user paused offers Resume only: no Retry, no Adjust, no failure wording", () => {
    const o = resumeOfferOf("user-paused", { canRetry: true });
    expect(o.primary.id).toBe("resume");
    expect(o.primary.label).toBe("Resume");
    expect(o.secondary).toEqual([]);
    expect(o.adjust).toBeUndefined();
  });

  test("a turn the user stopped offers Continue (same run) and Retry (run the turn again)", () => {
    const o = resumeOfferOf("user-stopped", { canRetry: true });
    expect(o.primary.id).toBe("continue");
    expect(o.secondary.map((a) => a.id)).toEqual(["retry"]);
    expect(o.adjust).toBeUndefined();
  });

  test.each<RunStopKind>(["error", "loop", "budget", "timeout"])("%s offers Retry, with Continue and extra iterations behind Adjust", (kind) => {
    const o = resumeOfferOf(kind, { canRetry: true });
    expect(o.primary.id).toBe("retry");
    expect(o.secondary).toEqual([]);
    expect(o.adjust?.reason.length).toBeGreaterThan(10);
    expect(o.adjust?.continueLabel).toBe("Continue");
  });

  test("a crash is not the agent's failure: Resume from the saved place, Retry beside it", () => {
    const o = resumeOfferOf("crash", { canRetry: true });
    expect(o.primary.id).toBe("resume");
    expect(o.secondary.map((a) => a.id)).toEqual(["retry"]);
    expect(o.adjust).toBeUndefined();
  });

  test("without a Retry (Runs page) the same-run action leads; failure kinds keep Adjust", () => {
    expect(resumeOfferOf("budget", { canRetry: false }).primary.id).toBe("continue");
    expect(resumeOfferOf("budget", { canRetry: false }).adjust).toBeDefined();
    expect(resumeOfferOf("user-stopped", { canRetry: false }).secondary).toEqual([]);
    expect(resumeOfferOf("user-paused", { canRetry: false }).primary.id).toBe("resume");
  });

  test("the budget reason talks about iterations, the loop reason steers to a note, never 'steps'", () => {
    expect(resumeOfferOf("budget", { canRetry: true }).adjust?.reason).toMatch(/iteration/i);
    expect(resumeOfferOf("loop", { canRetry: true }).adjust?.reason).toMatch(/note/i);
    for (const k of ["error", "loop", "budget", "timeout"] as const) {
      expect(resumeOfferOf(k, { canRetry: true }).adjust?.reason).not.toMatch(/\bsteps?\b/i);
    }
  });

  test("the busy wording follows the action: Resuming, Continuing", () => {
    expect(resumeOfferOf("user-paused", { canRetry: true }).busy).toBe("Resuming the run…");
    expect(resumeOfferOf("user-stopped", { canRetry: true }).busy).toBe("Continuing the run…");
  });
});

describe("isResumeIntent: a bare 'continue' or 'resume'", () => {
  test.each(["continue", "Continue", "  resume  ", "Continue.", "please continue", "resume please", "keep going", "go on", "carry on", "continue!"])(
    "%j is a resume request",
    (t) => expect(isResumeIntent(t)).toBe(true),
  );
  test.each(["continue the report with section 3", "resume my CV", "continue it in French", "", "retry", "what is a continuation?", "do not continue"])(
    "%j is a normal message",
    (t) => expect(isResumeIntent(t)).toBe(false),
  );
});
