import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { evaluateCommandPrecheck } from "../../src/automation/precheck.js";

describe("evaluateCommandPrecheck (zero-token shell precheck gate)", () => {
  test("wakes when command exits 0 and captures stdout", async () => {
    const res = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "printf 'new-events-found'",
        timeoutMs: 5_000,
      }),
    );
    expect(res.wake).toBe(true);
    expect(res.reason).toBe("command-passed");
    expect(res.diffPayload).toEqual({
      exitCode: 0,
      stdout: "new-events-found",
      stderr: "",
    });
  });

  test("skips (0 tokens) when command exits non-zero", async () => {
    const res = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "exit 1",
        timeoutMs: 5_000,
      }),
    );
    expect(res.wake).toBe(false);
    expect(res.reason).toBe("command-exited-1");
  });

  test("honours custom wakeOnExitCodes", async () => {
    const res = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "exit 2",
        wakeOnExitCodes: [0, 2],
      }),
    );
    expect(res.wake).toBe(true);
    expect(res.reason).toBe("command-passed");
  });

  test("times out slow commands and respects wakeOnTimeout (default false)", async () => {
    const skipped = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "sleep 2",
        timeoutMs: 50,
      }),
    );
    expect(skipped.wake).toBe(false);
    expect(skipped.reason).toBe("precheck-timeout");

    const woken = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "sleep 2",
        timeoutMs: 50,
        wakeOnTimeout: true,
      }),
    );
    expect(woken.wake).toBe(true);
    expect(woken.reason).toBe("precheck-timeout");
  });

  test("rejects empty command safely without failing Effect fiber", async () => {
    const res = await Effect.runPromise(
      evaluateCommandPrecheck({
        command: "   ",
      }),
    );
    expect(res.wake).toBe(false);
    expect(res.reason).toBe("precheck-error");
  });
});
