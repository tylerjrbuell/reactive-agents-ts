/**
 * `run-started.config.builder.toolPosture` records the tool posture a run was
 * started with (`task.metadata.context.toolPosture`): the six values of
 * `ToolPosture` (the five canonical approval postures plus `explicit`).
 * Anything else is ignored; absent leaves the snapshot byte-identical.
 *
 * Also pins `run-started.config.mechanisms.modelEscalation` (present only for an
 * opted-in run) and the product carrier: `run` / `runStream` / `chat` / `session`
 * turn / durable run each write the posture onto the task so the engine records it.
 *
 * RED-ON-CUT: drop `...toolPostureCarry(options?.toolPosture)` in reactive-agent.ts
 * (run), chat/engine.ts (chat/session), agent/run-durable.ts (durable) or the
 * `toolPosture` spread in agent/run-task-effect.ts -> the matching run case fails.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrace, type TraceEvent } from "@reactive-agents/trace";
import { APPROVAL_POSTURES } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { buildRunConfigSnapshot, readToolPosture, RUN_CONFIG_MAX_CHARS } from "../src/engine/execute-run-config";
import type { ToolPosture } from "../src/chat/todo-seed";
import type { ReactiveAgentsConfig } from "../src/types";
import { makeRuntimeConfig } from "../src/testing/index";

const ALL_POSTURES: readonly ToolPosture[] = [...APPROVAL_POSTURES, "explicit"];

const base: ReactiveAgentsConfig = makeRuntimeConfig();
const snap = (toolPosture?: ToolPosture, config: ReactiveAgentsConfig = base) =>
  buildRunConfigSnapshot({
    config, provider: "p", model: "m", lean: false, env: {},
    ...(toolPosture !== undefined ? { toolPosture } : {}),
  });

const taskWith = (ctx: Record<string, unknown> | undefined) => ({ metadata: ctx === undefined ? undefined : { context: ctx } }) as never;

describe("builder.toolPosture in the run config snapshot", () => {
  test("the accepted postures are the six canonical values", () => {
    expect([...ALL_POSTURES].sort()).toEqual(["answer-for-me", "auto", "edits-only", "explicit", "read-only", "require-approval"]);
  });

  test.each(ALL_POSTURES)("stamps %s", (posture) => {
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
  test("accepts the six values", () => {
    for (const p of ALL_POSTURES) {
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

describe("mechanisms.modelEscalation in the run config snapshot", () => {
  const withEscalation = (modelEscalation: { model: string; maxEscalations?: number; entropyThreshold?: number }): ReactiveAgentsConfig =>
    ({ ...base, reasoningOptions: { modelEscalation } }) as ReactiveAgentsConfig;

  test("absent when not configured", () => {
    expect("modelEscalation" in snap().mechanisms).toBe(false);
  });

  test("records enabled, the target model and only the thresholds the caller set", () => {
    const s = snap(undefined, withEscalation({ model: " big-model ", entropyThreshold: 0.6 }));
    expect(s.mechanisms["modelEscalation"]).toEqual({ enabled: true, model: "big-model", entropyThreshold: 0.6 });
  });

  test("a blank target model is inert and records nothing", () => {
    expect("modelEscalation" in snap(undefined, withEscalation({ model: "   " })).mechanisms).toBe(false);
  });
});

// ── Product carrier: the run option reaches `run-started.config` ──────────────

async function readEvents(dir: string): Promise<TraceEvent[]> {
  const out: TraceEvent[] = [];
  for (const name of await readdir(dir)) {
    if (name.endsWith(".jsonl")) out.push(...(await loadTrace(join(dir, name))).events);
  }
  return out;
}

type StartedConfig = { readonly builder?: Record<string, unknown>; readonly mechanisms?: Record<string, unknown> };

/** Build a scripted-provider agent, drive it with `drive`, and return the first run's `run-started.config`. */
async function startedConfig(
  drive: (agent: Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>>) => Promise<unknown>,
  opts: { durable?: boolean; modelEscalation?: { model: string } } = {},
): Promise<StartedConfig | undefined> {
  const root = await mkdtemp(join(tmpdir(), "ra-tool-posture-"));
  try {
    let builder = ReactiveAgents.create()
      .withName("tool-posture-pin")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }] as never)
      .withTools({ builtins: [], adaptive: false } as never)
      .withReasoning({
        defaultStrategy: "reactive",
        enableStrategySwitching: false,
        ...(opts.modelEscalation ? { modelEscalation: opts.modelEscalation } : {}),
      })
      .withObservability({ tracing: { dir: join(root, "traces") } });
    if (opts.durable) builder = builder.withDurableRuns({ dir: join(root, "durable") });
    const agent = await builder.build();
    await drive(agent);
    await agent.dispose();
    const started = (await readEvents(join(root, "traces"))).find((e) => e.kind === "run-started");
    return started?.kind === "run-started" ? (started.config as StartedConfig | undefined) : undefined;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("toolPosture run option reaches run-started.config", () => {
  test.each(ALL_POSTURES)("run({ toolPosture: %s }) records it", async (posture) => {
    const cfg = await startedConfig((a) => a.run("hello", { toolPosture: posture }));
    expect(cfg?.builder?.["toolPosture"]).toBe(posture);
  }, 20000);

  test("omitted records no toolPosture key", async () => {
    const cfg = await startedConfig((a) => a.run("hello"));
    expect(cfg?.builder).toBeDefined();
    expect("toolPosture" in (cfg?.builder ?? {})).toBe(false);
  }, 20000);

  test("a junk value reads as unset", async () => {
    const cfg = await startedConfig((a) => a.run("hello", { toolPosture: "yolo" as never }));
    expect("toolPosture" in (cfg?.builder ?? {})).toBe(false);
  }, 20000);

  test("durable run records it", async () => {
    const cfg = await startedConfig((a) => a.run("hello", { toolPosture: "answer-for-me" }), { durable: true });
    expect(cfg?.builder?.["toolPosture"]).toBe("answer-for-me");
  }, 20000);

  test("runStream records it", async () => {
    const cfg = await startedConfig(async (a) => {
      for await (const _ of a.runStream("hello", { toolPosture: "edits-only" })) void _;
    });
    expect(cfg?.builder?.["toolPosture"]).toBe("edits-only");
  }, 20000);

  const sessionStream = (sessionPosture: ToolPosture, turnPosture?: ToolPosture) =>
    startedConfig(async (a) => {
      const session = a.session({ toolPosture: sessionPosture });
      for await (const _ of session.runStream("hello", turnPosture ? { toolPosture: turnPosture } : undefined)) void _;
    });

  test("session turn: the session default is recorded", async () => {
    expect((await sessionStream("read-only"))?.builder?.["toolPosture"]).toBe("read-only");
  }, 20000);

  test("session turn: a per-turn value wins over the session default", async () => {
    expect((await sessionStream("read-only", "auto"))?.builder?.["toolPosture"]).toBe("auto");
  }, 20000);
});

describe("modelEscalation reaches run-started.config for an opted-in run", () => {
  test("present when configured", async () => {
    const cfg = await startedConfig((a) => a.run("hello"), { modelEscalation: { model: "bigger-model" } });
    expect(cfg?.mechanisms?.["modelEscalation"]).toEqual({ enabled: true, model: "bigger-model" });
  }, 20000);

  test("absent otherwise", async () => {
    const cfg = await startedConfig((a) => a.run("hello"));
    expect("modelEscalation" in (cfg?.mechanisms ?? {})).toBe(false);
  }, 20000);
});
