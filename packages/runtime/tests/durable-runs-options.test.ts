import { describe, test, expect } from "bun:test";
import { ReactiveAgents } from "../src/builder.js";
import type { DurableRunsOptions } from "../src/builder/types.js";
import { BuildValidationError } from "../src/build-validation.js";

const untyped = (value: unknown): DurableRunsOptions =>
  value as DurableRunsOptions;

const captureValidationError = (fn: () => unknown): BuildValidationError => {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeDefined();
  expect((caught as { _tag?: string })._tag).toBe("BuildValidationError");
  return caught as BuildValidationError;
};

describe("withDurableRuns config truthfulness (08 §5.2b)", () => {
  test("accepts omitted options and valid DurableRunsOptions keys", async () => {
    const dir = `/tmp/claude-1000/durable-opts-ok-${Date.now()}`;
    const agentDefault = await ReactiveAgents.create()
      .withName("durable-default")
      .withProvider("test")
      .withDurableRuns()
      .build();
    await agentDefault.dispose();

    const agentConfigured = await ReactiveAgents.create()
      .withName("durable-configured")
      .withProvider("test")
      .withDurableRuns({ dir, checkpointEvery: 2, retention: { keepCompleted: 10 } })
      .build();
    await agentConfigured.dispose();
  });

  test("rejects unknown key dbPath with BuildValidationError naming the bad and accepted keys", () => {
    const err = captureValidationError(() =>
      ReactiveAgents.create()
        .withName("durable-bad-key")
        .withProvider("test")
        .withDurableRuns(untyped({ dbPath: "./foo.db", checkpointEvery: 1 })),
    );
    expect(err.message).toContain("withDurableRuns()");
    expect(err.message).toContain("`dbPath`");
    expect(err.message).toContain("dir");
    expect(err.message).toContain("checkpointEvery");
    expect(err.message).toContain("retention");
  });

  test("rejects multiple unknown keys in one error", () => {
    const err = captureValidationError(() =>
      ReactiveAgents.create()
        .withDurableRuns(untyped({ dbPath: "./foo.db", enabled: true })),
    );
    expect(err.message).toContain("`dbPath`");
    expect(err.message).toContain("`enabled`");
  });

  test("rejects non-plain-object arguments with BuildValidationError", () => {
    for (const bad of [null, "./runs", 42, []]) {
      const err = captureValidationError(() =>
        ReactiveAgents.create().withDurableRuns(untyped(bad)),
      );
      expect(err.message).toContain("withDurableRuns()");
      expect(err.message).toContain("plain object");
    }
  });

  test("rejects non-positive or non-integer checkpointEvery with BuildValidationError", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, "2"]) {
      const err = captureValidationError(() =>
        ReactiveAgents.create().withDurableRuns(
          untyped({ checkpointEvery: bad }),
        ),
      );
      expect(err.message).toContain("checkpointEvery");
    }
  });
});
