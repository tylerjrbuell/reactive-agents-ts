/**
 * `run-started.config.builder.toolPosture` records the tool posture a run was
 * started with (`task.metadata.context.toolPosture`): read-only | explicit | auto.
 * Anything else is ignored; absent leaves the snapshot byte-identical.
 */
import { describe, expect, test } from "bun:test";
import { buildRunConfigSnapshot, readToolPosture, RUN_CONFIG_MAX_CHARS } from "../src/engine/execute-run-config";
import type { ReactiveAgentsConfig } from "../src/types";
import { makeRuntimeConfig } from "../src/testing/index";

const base: ReactiveAgentsConfig = makeRuntimeConfig();
const snap = (toolPosture?: "read-only" | "explicit" | "auto", config: ReactiveAgentsConfig = base) =>
  buildRunConfigSnapshot({
    config, provider: "p", model: "m", lean: false, env: {},
    ...(toolPosture !== undefined ? { toolPosture } : {}),
  });

const taskWith = (ctx: Record<string, unknown> | undefined) => ({ metadata: ctx === undefined ? undefined : { context: ctx } }) as never;

describe("builder.toolPosture in the run config snapshot", () => {
  test.each(["read-only", "explicit", "auto"] as const)("stamps %s", (posture) => {
    expect(snap(posture).builder["toolPosture"]).toBe(posture);
  });

  test("absent => no key, snapshot byte-identical to a run without the arg", () => {
    expect("toolPosture" in snap().builder).toBe(false);
    expect(JSON.stringify(snap())).toBe(JSON.stringify(buildRunConfigSnapshot({ config: base, provider: "p", model: "m", lean: false, env: {} })));
  });

  test("survives truncation (tiny, deterministic)", () => {
    // `builder.harness` is recorded raw, so an oversized value forces the truncation path.
    const huge: ReactiveAgentsConfig = { ...base, reasoningOptions: { harness: { promptDumpPathPrefix: "x".repeat(9000) } } };
    const s = snap("read-only", huge);
    expect(s.truncated).toBe(true);
    expect(s.builder["toolPosture"]).toBe("read-only");
    expect(JSON.stringify(s).length).toBeLessThan(RUN_CONFIG_MAX_CHARS);
  });
});

describe("readToolPosture (task carrier)", () => {
  test("accepts the three literals", () => {
    for (const p of ["read-only", "explicit", "auto"] as const) {
      expect(readToolPosture(taskWith({ toolPosture: p }))).toBe(p);
    }
  });

  test("ignores invalid strings, non-strings and absent context", () => {
    expect(readToolPosture(taskWith({ toolPosture: "yolo" }))).toBeUndefined();
    expect(readToolPosture(taskWith({ toolPosture: 3 }))).toBeUndefined();
    expect(readToolPosture(taskWith({ toolPosture: { x: 1 } }))).toBeUndefined();
    expect(readToolPosture(taskWith({}))).toBeUndefined();
    expect(readToolPosture(taskWith(undefined))).toBeUndefined();
  });
});
