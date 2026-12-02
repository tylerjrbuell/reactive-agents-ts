/**
 * Measurement-only trace fields (debuggability audit 2026-11-03, §5 items 1+5):
 *  - `run-started.config` records the resolved harness config, secret-free.
 *  - `run-started.origin` records the caller.
 *  - `run-aborted` is left when the run ends without `run-completed`.
 * Read back through the normalized trace (`loadTrace`), the diagnose consumer path.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrace, type TraceEvent } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src";
import { buildRunConfigSnapshot, resolveRunOrigin } from "../src/engine/execute-run-config";
import type { ReactiveAgentsConfig } from "../src/types";
import { makeModelCalibration, makeRuntimeConfig } from "../src/testing/index";

const TRACE_DIR = mkdtempSync(join(tmpdir(), "ra-run-config-"));
const PRIOR_DIR = process.env.REACTIVE_AGENTS_TRACE_DIR;
const PRIOR_FLAG = process.env.REACTIVE_AGENTS_TRACE;
process.env.REACTIVE_AGENTS_TRACE_DIR = TRACE_DIR;
delete process.env.REACTIVE_AGENTS_TRACE;

const SECRET = "sk-ant-SUPERSECRET-0123456789";
const PIN_HOME = "/home/pin-user/private-ra-home";

afterAll(() => {
  if (PRIOR_DIR === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR;
  else process.env.REACTIVE_AGENTS_TRACE_DIR = PRIOR_DIR;
  if (PRIOR_FLAG !== undefined) process.env.REACTIVE_AGENTS_TRACE = PRIOR_FLAG;
  delete process.env.RA_SAFE_PIN_FLAG;
  delete process.env.RA_PIN_API_KEY;
  delete process.env.RA_PIN_HOME_DIR;
  rmSync(TRACE_DIR, { recursive: true, force: true });
});

const eventsOf = async (path: string): Promise<readonly TraceEvent[]> => (await loadTrace(path)).events;

const newTraceFiles = (before: ReadonlySet<string>): string[] =>
  readdirSync(TRACE_DIR).filter((f) => f.endsWith(".jsonl") && !before.has(f));

describe("run-started config + origin", () => {
  test("config is populated, deterministic, secret-free; origin defaults to user", async () => {
    process.env.RA_SAFE_PIN_FLAG = "1";
    process.env.RA_PIN_API_KEY = SECRET;
    process.env.RA_PIN_HOME_DIR = PIN_HOME;
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withSystemPrompt(`never leak ${SECRET}`)
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(3)
      .build();
    const result = await agent.run("config pin");
    await agent.dispose();
    const events = await eventsOf(result.metadata.tracePath!);
    const started = events.find((e) => e.kind === "run-started");
    expect(started?.kind).toBe("run-started");
    if (started?.kind !== "run-started") return;
    const cfg = started.config as {
      mechanisms: Record<string, unknown>;
      builder: Record<string, unknown>;
      env: Record<string, string>;
    };
    expect(Object.keys(cfg)).toEqual(["mechanisms", "disclosure", "builder", "env", "calibration"]);
    expect(cfg.builder.maxIterations).toBe(3);
    expect(cfg.builder.strategy).toBe("reactive");
    expect(cfg.mechanisms.leanHarness).toBe(false);
    expect(typeof cfg.mechanisms.lazyDisclosure).toBe("boolean");
    expect(cfg.env.RA_SAFE_PIN_FLAG).toBe("1");
    expect(cfg.env.RA_PIN_API_KEY).toBe("<redacted>");
    expect(cfg.env.RA_PIN_HOME_DIR).toBe("<set>");
    expect(JSON.stringify(started)).not.toContain(SECRET);
    expect(JSON.stringify(started)).not.toContain(PIN_HOME);
    expect(started.origin).toBe("user");
  });

  test("explicit origin option rides to run-started.origin", async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .build();
    const result = await agent.run("title this chat", { origin: "cortex-utility" });
    await agent.dispose();
    const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
    expect(started?.kind === "run-started" && started.origin).toBe("cortex-utility");
  });

  test(".withTools({ disclosure }) is recorded with its source on run-started.config.disclosure", async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({ disclosure: "discover", schemaBudget: 2500 })
      .build();
    const result = await agent.run("disclosure pin");
    await agent.dispose();
    const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
    const c = (started?.kind === "run-started" ? started.config : {}) as {
      disclosure?: unknown;
      mechanisms?: Record<string, unknown>;
    };
    expect(c.disclosure).toEqual({ mode: "discover", source: "withTools", schemaBudget: 2500 });
    expect(c.mechanisms?.toolIndex).toBe(false);
    expect(c.mechanisms?.toolDiscovery).toBe(true);
    expect(c.mechanisms?.toolSchemaBudget).toBe(2500);
  });

  test("lean harness is recorded as a mechanism", async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withLeanHarness()
      .build();
    const result = await agent.run("lean pin");
    await agent.dispose();
    const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
    const mech = (started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> };
    expect(mech.mechanisms?.leanHarness).toBe(true);
    expect(mech.mechanisms?.strategySwitching).toBe(false);
  });

  test(".withHarness({ actOrAnswer }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const on = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withHarness({ actOrAnswer: true })
      .build();
    const onMech = await mechanismsOf(on.run("act-or-answer pin"));
    await on.dispose();
    expect(onMech?.actOrAnswer).toBe(true);

    const prior = process.env.RA_ACT_OR_ANSWER;
    delete process.env.RA_ACT_OR_ANSWER;
    const off = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .build();
    const offMech = await mechanismsOf(off.run("act-or-answer default pin"));
    await off.dispose();
    if (prior !== undefined) process.env.RA_ACT_OR_ANSWER = prior;
    expect(offMech?.actOrAnswer).toBe(false);
    // Never configured: the trace says so ("default-off"), not "explicit".
    expect(offMech?.actOrAnswerSource).toBe("default-off");
  });

  test("bench-style run (RA_ACT_OR_ANSWER env, no withHarness) stamps config.mechanisms.actOrAnswerSource", async () => {
    const prior = process.env.RA_ACT_OR_ANSWER;
    const read = async (): Promise<Record<string, unknown> | undefined> => {
      const agent = await ReactiveAgents.create()
        .withName("bench-aoa-source")
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const result = await agent.run("act-or-answer env pin");
      await agent.dispose();
      const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    try {
      process.env.RA_ACT_OR_ANSWER = "1";
      const on = await read();
      expect(on?.actOrAnswer).toBe(true);
      expect(on?.actOrAnswerSource).toBe("explicit");
      delete process.env.RA_ACT_OR_ANSWER;
      const off = await read();
      expect(off?.actOrAnswer).toBe(false);
      expect(off?.actOrAnswerSource).toBe("default-off");
    } finally {
      if (prior === undefined) delete process.env.RA_ACT_OR_ANSWER;
      else process.env.RA_ACT_OR_ANSWER = prior;
    }
  });

  test('actOrAnswer "auto" records the mode the resolved calibration picks, with its source', async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withCalibration(makeModelCalibration({ modelId: "test-model", actOrAnswer: "proactive" }))
      .withHarness({ actOrAnswer: "auto" })
      .build();
    const result = await agent.run("act-or-answer auto pin");
    await agent.dispose();
    const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
    const mech = ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
      .mechanisms;
    expect(mech?.actOrAnswer).toBe("proactive");
    expect(mech?.actOrAnswerSource).toBe("calibration");
  });

  test(".withHarness({ inputCoverage: true }) is recorded as a mechanism", async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withHarness({ inputCoverage: true })
      .build();
    const result = await agent.run("input-coverage pin");
    await agent.dispose();
    const started = (await eventsOf(result.metadata.tracePath!)).find((e) => e.kind === "run-started");
    const mech = ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
      .mechanisms;
    expect(mech?.inputCoverage).toBe(true);
  });

  test(".withHarness({ stableToolList: true }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_STABLE_TOOL_LIST;
    delete process.env.RA_STABLE_TOOL_LIST;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ stableToolList: true })
        .build();
      const onMech = await mechanismsOf(on.run("stable-tool-list pin"));
      await on.dispose();
      expect(onMech?.stableToolList).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const offMech = await mechanismsOf(off.run("stable-tool-list default pin"));
      await off.dispose();
      expect(offMech?.stableToolList).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_STABLE_TOOL_LIST = prior;
    }
  });

  test(".withHarness({ compactCallConstraints: true }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_COMPACT_CALL_CONSTRAINTS;
    delete process.env.RA_COMPACT_CALL_CONSTRAINTS;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ compactCallConstraints: true })
        .build();
      const onMech = await mechanismsOf(on.run("compact-call-constraints pin"));
      await on.dispose();
      expect(onMech?.compactCallConstraints).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const offMech = await mechanismsOf(off.run("compact-call-constraints default pin"));
      await off.dispose();
      expect(offMech?.compactCallConstraints).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_COMPACT_CALL_CONSTRAINTS = prior;
    }
  });

  test(".withHarness({ wrapUpReserve: true }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_WRAPUP_RESERVE;
    delete process.env.RA_WRAPUP_RESERVE;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ wrapUpReserve: true })
        .build();
      const onMech = await mechanismsOf(on.run("wrapup-reserve pin"));
      await on.dispose();
      expect(onMech?.wrapUpReserve).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const offMech = await mechanismsOf(off.run("wrapup-reserve default pin"));
      await off.dispose();
      expect(offMech?.wrapUpReserve).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_WRAPUP_RESERVE = prior;
    }
  });

  test("budgetAnswerTurn is recorded as a mechanism (default on; .withHarness({ budgetAnswerTurn: false }) turns it off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_BUDGET_ANSWER_TURN;
    delete process.env.RA_BUDGET_ANSWER_TURN;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const onMech = await mechanismsOf(on.run("budget-answer-turn default pin"));
      await on.dispose();
      expect(onMech?.budgetAnswerTurn).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ budgetAnswerTurn: false })
        .build();
      const offMech = await mechanismsOf(off.run("budget-answer-turn opt-out pin"));
      await off.dispose();
      expect(offMech?.budgetAnswerTurn).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_BUDGET_ANSWER_TURN = prior;
    }
  });

  test(".withHarness({ leanThinking: true }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_LEAN_THINKING;
    delete process.env.RA_LEAN_THINKING;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ leanThinking: true })
        .build();
      const onMech = await mechanismsOf(on.run("lean-thinking pin"));
      await on.dispose();
      expect(onMech?.leanThinking).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const offMech = await mechanismsOf(off.run("lean-thinking default pin"));
      await off.dispose();
      expect(offMech?.leanThinking).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_LEAN_THINKING = prior;
    }
  });

  test(".withHarness({ computeOffload: true }) is recorded as a mechanism (default off)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_COMPUTE_OFFLOAD;
    delete process.env.RA_COMPUTE_OFFLOAD;
    try {
      const on = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ computeOffload: true })
        .build();
      const onMech = await mechanismsOf(on.run("compute-offload pin"));
      await on.dispose();
      expect(onMech?.computeOffload).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const offMech = await mechanismsOf(off.run("compute-offload default pin"));
      await off.dispose();
      expect(offMech?.computeOffload).toBe(false);
    } finally {
      if (prior !== undefined) process.env.RA_COMPUTE_OFFLOAD = prior;
    }
  });

  test("planToolCatalog is recorded as a mechanism: default ON; .withHarness({ planToolCatalog: false }) and RA_PLAN_TOOL_CATALOG=0 turn it off", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const prior = process.env.RA_PLAN_TOOL_CATALOG;
    delete process.env.RA_PLAN_TOOL_CATALOG;
    try {
      const dflt = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const dfltMech = await mechanismsOf(dflt.run("plan-tool-catalog default pin"));
      await dflt.dispose();
      expect(dfltMech?.planToolCatalog).toBe(true);

      const off = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withHarness({ planToolCatalog: false })
        .build();
      const offMech = await mechanismsOf(off.run("plan-tool-catalog explicit-off pin"));
      await off.dispose();
      expect(offMech?.planToolCatalog).toBe(false);

      process.env.RA_PLAN_TOOL_CATALOG = "0";
      const envOff = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" })
        .build();
      const envMech = await mechanismsOf(envOff.run("plan-tool-catalog env-off pin"));
      await envOff.dispose();
      expect(envMech?.planToolCatalog).toBe(false);
    } finally {
      delete process.env.RA_PLAN_TOOL_CATALOG;
      if (prior !== undefined) process.env.RA_PLAN_TOOL_CATALOG = prior;
    }
  });

  test("planBudget and wrapUpReserve are recorded as mechanisms: both default OFF; explicit config and env flip them", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const build = (harness?: { planBudget?: boolean }) => {
      const b = ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" });
      return (harness ? b.withHarness(harness) : b).build();
    };
    const priorPb = process.env.RA_PLAN_BUDGET;
    const priorWr = process.env.RA_WRAPUP_RESERVE;
    delete process.env.RA_PLAN_BUDGET;
    delete process.env.RA_WRAPUP_RESERVE;
    try {
      const dflt = await build();
      const dfltMech = await mechanismsOf(dflt.run("plan-budget default pin"));
      await dflt.dispose();
      // Opt-in (2026-11-16 plan-posture ablation: +15-36% tokens, no lift).
      expect(dfltMech?.planBudget).toBe(false);
      expect(dfltMech?.wrapUpReserve).toBe(false);

      const on = await build({ planBudget: true });
      const onMech = await mechanismsOf(on.run("plan-budget explicit-on pin"));
      await on.dispose();
      expect(onMech?.planBudget).toBe(true);

      process.env.RA_PLAN_BUDGET = "1";
      process.env.RA_WRAPUP_RESERVE = "1";
      const env = await build();
      const envMech = await mechanismsOf(env.run("plan-budget env pin"));
      await env.dispose();
      expect(envMech?.planBudget).toBe(true);
      expect(envMech?.wrapUpReserve).toBe(true);

      // explicit config beats env
      const explicitOff = await build({ planBudget: false });
      const offMech = await mechanismsOf(explicitOff.run("plan-budget explicit-off pin"));
      await explicitOff.dispose();
      expect(offMech?.planBudget).toBe(false);
    } finally {
      delete process.env.RA_PLAN_BUDGET;
      delete process.env.RA_WRAPUP_RESERVE;
      if (priorPb !== undefined) process.env.RA_PLAN_BUDGET = priorPb;
      if (priorWr !== undefined) process.env.RA_WRAPUP_RESERVE = priorWr;
    }
  });

  test("autoTick and bookkeepingRefund are recorded as mechanisms: default ON; explicit config and env turn each off, explicit config beats env", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const build = (harness?: { autoTick?: boolean; bookkeepingRefund?: boolean }) => {
      const b = ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" });
      return (harness ? b.withHarness(harness) : b).build();
    };
    const prior = { tick: process.env.RA_AUTO_TICK, refund: process.env.RA_BOOKKEEPING_REFUND };
    delete process.env.RA_AUTO_TICK;
    delete process.env.RA_BOOKKEEPING_REFUND;
    try {
      const dflt = await build();
      const dfltMech = await mechanismsOf(dflt.run("auto-tick default pin"));
      await dflt.dispose();
      expect([dfltMech?.autoTick, dfltMech?.bookkeepingRefund]).toEqual([true, true]);

      const off = await build({ autoTick: false, bookkeepingRefund: false });
      const offMech = await mechanismsOf(off.run("auto-tick explicit-off pin"));
      await off.dispose();
      expect([offMech?.autoTick, offMech?.bookkeepingRefund]).toEqual([false, false]);

      process.env.RA_AUTO_TICK = "0";
      process.env.RA_BOOKKEEPING_REFUND = "0";
      const env = await build();
      const envMech = await mechanismsOf(env.run("auto-tick env pin"));
      await env.dispose();
      expect([envMech?.autoTick, envMech?.bookkeepingRefund]).toEqual([false, false]);

      const explicitOn = await build({ autoTick: true, bookkeepingRefund: true });
      const onMech = await mechanismsOf(explicitOn.run("auto-tick explicit-on pin"));
      await explicitOn.dispose();
      expect([onMech?.autoTick, onMech?.bookkeepingRefund]).toEqual([true, true]);
    } finally {
      delete process.env.RA_AUTO_TICK;
      delete process.env.RA_BOOKKEEPING_REFUND;
      if (prior.tick !== undefined) process.env.RA_AUTO_TICK = prior.tick;
      if (prior.refund !== undefined) process.env.RA_BOOKKEEPING_REFUND = prior.refund;
    }
  });

  test("planRecon is recorded as a mechanism: default OFF; explicit config and RA_PLAN_RECON=1 turn it on", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const build = (harness?: { planRecon?: boolean }) => {
      const b = ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withReasoning({ defaultStrategy: "reactive" });
      return (harness ? b.withHarness(harness) : b).build();
    };
    const prior = process.env.RA_PLAN_RECON;
    delete process.env.RA_PLAN_RECON;
    try {
      const dflt = await build();
      const dfltMech = await mechanismsOf(dflt.run("plan-recon default pin"));
      await dflt.dispose();
      expect(dfltMech?.planRecon).toBe(false);

      const on = await build({ planRecon: true });
      const onMech = await mechanismsOf(on.run("plan-recon explicit-on pin"));
      await on.dispose();
      expect(onMech?.planRecon).toBe(true);

      process.env.RA_PLAN_RECON = "1";
      const env = await build();
      const envMech = await mechanismsOf(env.run("plan-recon env pin"));
      await env.dispose();
      expect(envMech?.planRecon).toBe(true);

      // explicit config beats env
      const off = await build({ planRecon: false });
      const offMech = await mechanismsOf(off.run("plan-recon explicit-off pin"));
      await off.dispose();
      expect(offMech?.planRecon).toBe(false);
    } finally {
      delete process.env.RA_PLAN_RECON;
      if (prior !== undefined) process.env.RA_PLAN_RECON = prior;
    }
  });

  test("llmRecoveryBudget is recorded as a mechanism (default 2; .withHarness({ llmRecoveryBudget: 0 }) gives 0)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const zero = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withHarness({ llmRecoveryBudget: 0 })
      .build();
    const zeroMech = await mechanismsOf(zero.run("llm-recovery-budget zero pin"));
    await zero.dispose();
    expect(zeroMech?.llmRecoveryBudget).toBe(0);

    const dflt = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .build();
    const dfltMech = await mechanismsOf(dflt.run("llm-recovery-budget default pin"));
    await dflt.dispose();
    expect(dfltMech?.llmRecoveryBudget).toBe(2);
  });

  test("repetitionBackstop is recorded as a mechanism (default 0.75 fraction; .withHarness({ repetitionBackstop: { maxCalls: 3 } }) gives maxCalls 3)", async () => {
    const mechanismsOf = async (agentRun: Promise<{ metadata: { tracePath?: string } }>) => {
      const started = (await eventsOf((await agentRun).metadata.tracePath!)).find((e) => e.kind === "run-started");
      return ((started?.kind === "run-started" ? started.config : {}) as { mechanisms?: Record<string, unknown> })
        .mechanisms;
    };
    const capped = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withHarness({ repetitionBackstop: { maxCalls: 3 } })
      .build();
    const cappedMech = await mechanismsOf(capped.run("repetition-backstop maxCalls pin"));
    await capped.dispose();
    expect(cappedMech?.repetitionBackstop).toEqual({ maxCalls: 3 });

    const dflt = await ReactiveAgents.create()
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withReasoning({ defaultStrategy: "reactive" })
      .build();
    const dfltMech = await mechanismsOf(dflt.run("repetition-backstop default pin"));
    await dflt.dispose();
    expect(dfltMech?.repetitionBackstop).toEqual({ iterationFraction: 0.75 });
  });
});

describe("run-aborted sentinel", () => {
  test("interrupted run leaves run-aborted(interrupt) and no run-completed", async () => {
    const before = new Set(readdirSync(TRACE_DIR));
    const agent = await ReactiveAgents.create()
      .withName("abort-sentinel")
      .withTestScenario([{ text: "slow", delayMs: 1500 }])
      .withKillSwitch()
      .build();
    const runP = agent.run("abort me", { taskId: "abort-sentinel-1" }).then(() => "resolved", () => "rejected");
    setTimeout(() => void agent.terminate("pin terminate"), 60);
    expect(await runP).toBe("rejected");
    await agent.dispose();
    const files = newTraceFiles(before);
    expect(files.length).toBe(1);
    const events = await eventsOf(join(TRACE_DIR, files[0]!));
    const aborted = events.find((e) => e.kind === "run-aborted");
    expect(aborted).toBeDefined();
    if (aborted?.kind !== "run-aborted") return;
    expect(["interrupt", "failure"]).toContain(aborted.causeClass);
    expect(events.some((e) => e.kind === "run-completed")).toBe(false);
    expect(events.some((e) => e.kind === "run-started")).toBe(true);
  }, 10_000);
});

describe("pure helpers", () => {
  const base: ReactiveAgentsConfig = makeRuntimeConfig({
    maxIterations: 4, agentId: "a",
    systemPrompt: SECRET, receiptSigningKey: SECRET,
  });

  test("snapshot is stable and carries no prompt or key material", () => {
    const a = buildRunConfigSnapshot({ config: base, provider: "p", model: "m", lean: false, env: { RA_X: "1", RA_TOKEN_Q: SECRET } });
    const b = buildRunConfigSnapshot({ config: base, provider: "p", model: "m", lean: false, env: { RA_X: "1", RA_TOKEN_Q: SECRET } });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(a)).not.toContain(SECRET);
    expect(a.env).toEqual({ RA_TOKEN_Q: "<redacted>", RA_X: "1" });
  });

  test("env records only boolean/number values: a path or free text records <set>, a secret name <redacted>", () => {
    const home = "/home/someone/.ra-test-home";
    const s = buildRunConfigSnapshot({
      config: base, provider: "p", model: "m", lean: false,
      env: {
        RA_TEST_REAL_HOME: home, RA_ABL_CAL_DIR: "./cal dir", RA_NOTE: "free text",
        RA_FLAG: " on ", RA_N: "-2.5", RA_SEED: "4000", RA_BOOL: "False",
        RA_PIN_API_KEY: SECRET, RA_EMPTY: "", NOT_RA: home,
      },
    });
    expect(s.env).toEqual({
      RA_ABL_CAL_DIR: "<set>", RA_BOOL: "False", RA_FLAG: "on", RA_N: "-2.5",
      RA_NOTE: "<set>", RA_PIN_API_KEY: "<redacted>", RA_SEED: "4000", RA_TEST_REAL_HOME: "<set>",
    });
    expect(JSON.stringify(s)).not.toContain(home);
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });

  test("snapshot is size-bounded", () => {
    const huge: ReactiveAgentsConfig = { ...base, allowedTools: Array.from({ length: 5000 }, (_, i) => `tool-${i}-${"x".repeat(40)}`) };
    const s = buildRunConfigSnapshot({ config: huge, provider: "p", model: "m", lean: false });
    expect(JSON.stringify(s).length).toBeLessThan(8 * 1024);
  });

  test('actOrAnswer: "auto" resolves like the kernel (calibration > provider default); explicit wins', () => {
    const mech = (harness: ReactiveAgentsConfig["reasoningOptions"], provider: string, calibration?: { actOrAnswer?: "proactive" | "retry" | "off" }) => {
      const config: ReactiveAgentsConfig = { ...base, provider: provider as ReactiveAgentsConfig["provider"], reasoningOptions: harness };
      const m = buildRunConfigSnapshot({ config, provider, model: "m", lean: false, env: {}, ...(calibration ? { calibration } : {}) }).mechanisms;
      return [m.actOrAnswer, m.actOrAnswerSource];
    };
    const auto = { harness: { actOrAnswer: "auto" as const } };
    expect(mech(auto, "anthropic", { actOrAnswer: "proactive" })).toEqual(["proactive", "calibration"]);
    expect(mech(auto, "ollama", { actOrAnswer: "off" })).toEqual([false, "calibration"]);
    expect(mech(auto, "anthropic", { actOrAnswer: "retry" })).toEqual([true, "calibration"]);
    expect(mech(auto, "ollama")).toEqual([true, "default"]);
    expect(mech(auto, "anthropic")).toEqual([false, "default"]);
    expect(mech({ harness: { actOrAnswer: "proactive" } }, "ollama", { actOrAnswer: "off" })).toEqual(["proactive", "explicit"]);
  });

  test("inputCoverage mechanism follows the resolved harness: explicit config beats the env", () => {
    const mech = (harness: ReactiveAgentsConfig["reasoningOptions"]) =>
      buildRunConfigSnapshot({ config: { ...base, reasoningOptions: harness }, provider: "p", model: "m", lean: false, env: {} })
        .mechanisms.inputCoverage;
    const prior = process.env.RA_INPUT_COVERAGE;
    delete process.env.RA_INPUT_COVERAGE;
    try {
      expect(mech(undefined)).toBe(false);
      expect(mech({ harness: { inputCoverage: true } })).toBe(true);
      process.env.RA_INPUT_COVERAGE = "1";
      expect(mech(undefined)).toBe(true);
      expect(mech({ harness: { inputCoverage: false } })).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.RA_INPUT_COVERAGE;
      else process.env.RA_INPUT_COVERAGE = prior;
    }
  });

  test("origin resolution: explicit > subagent > user; junk ignored", () => {
    const t = (context?: Record<string, unknown>) => ({ metadata: { tags: [], ...(context ? { context } : {}) } }) as never;
    expect(resolveRunOrigin(t())).toBe("user");
    expect(resolveRunOrigin(t({ origin: "gateway" }))).toBe("gateway");
    expect(resolveRunOrigin(t({ origin: "bogus" }))).toBe("user");
    expect(resolveRunOrigin(t({ parentAgentId: "p" }))).toBe("subagent");
    expect(resolveRunOrigin(t({ origin: "eval", parentAgentId: "p" }))).toBe("eval");
  });
});
