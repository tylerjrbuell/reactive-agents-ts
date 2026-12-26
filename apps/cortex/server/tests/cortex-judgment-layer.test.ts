// Run: bun run repo test apps/cortex/server/tests/cortex-judgment-layer.test.ts
//
// Answer-for-me with no paid key: the pure fallback order (jev -> ollama -> llm -> none), its
// application in the one build funnel, and the framework decider (`evaluateAnswerForMe`) fed a
// mocked JudgmentService to prove Cortex's wiring keeps the red-line floor and fails closed.
// Zero tokens: no backend is ever called.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { JudgmentService, makeJudgmentServiceLive, type JudgmentBackend } from "@reactive-agents/judgment";
import type { JudgmentBuilderOptions } from "@reactive-agents/runtime";
import { evaluateAnswerForMe, type AnswerForMeHumanDecision } from "@reactive-agents/tools";
import { resolveJudgmentFallback, settingsFastOllamaModel, type JudgmentFallbackInputs } from "../services/cortex-judgment-layer.js";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { patchPreferences } from "../services/preferences.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { TYPESAFE_KEY_ID } from "../services/cortex-judgment.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import { buildToolPosturePolicy } from "../services/tool-posture.js";

const base = (over: Partial<JudgmentFallbackInputs> = {}): JudgmentFallbackInputs => ({
  posture: "answer-for-me",
  typesafeEnvKey: false,
  session: {},
  ...over,
});

describe("resolveJudgmentFallback order", () => {
  it("jev when a saved TypeSafe key resolves, carrying the key", () => {
    const r = resolveJudgmentFallback(
      base({ typesafeKey: "ts-key", session: { provider: "ollama", model: "qwen3" } }),
    );
    expect(r).toEqual({ source: "jev", options: { backend: "jev", apiKey: "ts-key" } });
  });

  it("an explicitly set fast Ollama model wins over a saved TypeSafe key and the env key", () => {
    const r = resolveJudgmentFallback(
      base({ typesafeKey: "ts-key", typesafeEnvKey: true, fastOllamaModel: "nimble", session: { provider: "ollama", model: "qwen3" } }),
    );
    expect(r).toEqual({ source: "ollama", options: { backend: "ollama", model: "nimble" } });
  });

  it("jev when only TYPESAFE_API_KEY is set (no key passed: the framework reads the env)", () => {
    expect(resolveJudgmentFallback(base({ typesafeEnvKey: true, session: { provider: "openai", model: "gpt" } }))).toEqual({
      source: "jev",
      options: { backend: "jev" },
    });
  });

  it("ollama with the Settings fast model, even when the session is another provider", () => {
    const r = resolveJudgmentFallback(
      base({ fastOllamaModel: "nimble", session: { provider: "openai", model: "gpt", ollamaEndpoint: "http://h:11434" } }),
    );
    expect(r).toEqual({ source: "ollama", options: { backend: "ollama", model: "nimble", baseUrl: "http://h:11434" } });
  });

  it("ollama with the session's own System-1 decision model (e.g. nimble, clef) when no fast model is set", () => {
    const r = resolveJudgmentFallback(
      base({ session: { provider: "ollama", model: " nimble:latest ", ollamaEndpoint: "http://localhost:11434" } }),
    );
    expect(r).toEqual({ source: "ollama", options: { backend: "ollama", model: "nimble:latest", baseUrl: "http://localhost:11434" } });
  });

  it("falls back to llm when the Ollama session model is not a dedicated System-1 decision model (e.g. qwen3:4b)", () => {
    const r = resolveJudgmentFallback(
      base({ session: { provider: "ollama", model: " qwen3:4b ", ollamaEndpoint: "http://localhost:11434" } }),
    );
    expect(r).toEqual({ source: "llm", options: { backend: "llm" } });
  });

  it("llm on a non-Ollama session provider", () => {
    expect(resolveJudgmentFallback(base({ session: { provider: "anthropic", model: "claude" } }))).toEqual({
      source: "llm",
      options: { backend: "llm" },
    });
  });

  it("none with no key, no Ollama model and no usable session provider", () => {
    expect(resolveJudgmentFallback(base())).toEqual({ source: "none" });
    expect(resolveJudgmentFallback(base({ session: { provider: "  " } }))).toEqual({ source: "none" });
    // An Ollama session with no model cannot name an Ollama backend model, and the llm step skips Ollama.
    expect(resolveJudgmentFallback(base({ session: { provider: "ollama" } }))).toEqual({ source: "none" });
  });

  it("only Answer-for-me gets a fallback", () => {
    for (const posture of [undefined, "auto", "read-only", "require-approval", "edits-only", "explicit"]) {
      expect(
        resolveJudgmentFallback(base({ posture, typesafeKey: "ts-key", session: { provider: "anthropic" } })),
      ).toEqual({ source: "none" });
    }
  });
});

describe("the build funnel applies the fallback", () => {
  let dir: string;
  let store: ProviderKeyStore;
  const savedEnv = process.env.TYPESAFE_API_KEY;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortex-judgment-layer-"));
    store = new ProviderKeyStore({ dir, env: {}, now: () => 1_000 });
    delete process.env.TYPESAFE_API_KEY;
  });
  afterEach(() => {
    installProviderKeyStore(null);
    rmSync(dir, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = savedEnv;
  });

  const judgmentOf = (b: unknown): JudgmentBuilderOptions | undefined =>
    (b as { _judgmentOptions?: JudgmentBuilderOptions })._judgmentOptions;
  const afm = buildToolPosturePolicy("answer-for-me");

  it("an Answer-for-me agent on a non-Ollama provider gets the llm backend; the posture reaches the builder", async () => {
    const b = await cortexAgentBuilder({ provider: "test", toolPolicy: afm, approvalPolicy: { mode: "detach" } });
    expect(judgmentOf(b)).toEqual({ backend: "llm" });
    // The framework turns on its 3-tier decider from this posture (runtime-construction `postureIsAnswerForMe`),
    // and `detach` outside durable runs is the live human gate it hands the escalation to.
    expect((b as unknown as { _policy?: { tools?: { posture?: string } } })._policy?.tools?.posture).toBe("answer-for-me");
    expect((b as unknown as { _approvalPolicy?: { mode?: string } })._approvalPolicy?.mode).toBe("detach");
  });

  it("a saved TypeSafe key picks jev and rides the builder, never the config", async () => {
    store.set(TYPESAFE_KEY_ID, "ts-fake-layer-0123456789");
    installProviderKeyStore(store);
    const b = await cortexAgentBuilder({ provider: "test", toolPolicy: afm });
    expect(judgmentOf(b)).toEqual({ backend: "jev", apiKey: "ts-fake-layer-0123456789" });
    expect(JSON.stringify(b.toConfig())).not.toContain("ts-fake-layer-0123456789");
  });

  it("an Ollama session with a non-System-1 model (qwen3:4b) falls back to the llm backend", async () => {
    const b = await cortexAgentBuilder({ provider: "ollama", model: "qwen3:4b", toolPolicy: afm });
    expect(judgmentOf(b)).toEqual({ backend: "llm" });
  });

  it("an Ollama session with a System-1 decision model (nimble) picks the ollama backend on the effective endpoint", async () => {
    const b = await cortexAgentBuilder({ provider: "ollama", model: "nimble", toolPolicy: afm });
    const o = judgmentOf(b);
    expect(o?.backend).toBe("ollama");
    expect(o?.model).toBe("nimble");
    expect(typeof o?.baseUrl).toBe("string");
  });

  it("an Ollama session with no model and no key wires no judgment (calls fall through to the human card)", async () => {
    expect(judgmentOf(await cortexAgentBuilder({ provider: "ollama", toolPolicy: afm }))).toBeUndefined();
  });

  it("the desk user's Lab · Judgment setup wins over the fallback", async () => {
    const b = await cortexAgentBuilder({
      provider: "test",
      toolPolicy: afm,
      judgment: { enabled: true, backend: "ollama", model: "nimble" },
    });
    expect(judgmentOf(b)).toEqual({ backend: "ollama", model: "nimble" });
  });

  it("other postures stay judgment-free", async () => {
    expect(judgmentOf(await cortexAgentBuilder({ provider: "test", toolPolicy: buildToolPosturePolicy("auto") }))).toBeUndefined();
    expect(judgmentOf(await cortexAgentBuilder({ provider: "test" }))).toBeUndefined();
  });

  it("forwards fastOllamaModel from Settings preferences into resolveJudgmentFallback", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    try {
      expect(settingsFastOllamaModel(db)).toBeUndefined();
      await Effect.runPromise(patchPreferences(db, { fastOllamaModel: "  nimble:latest  " }));
      const fast = settingsFastOllamaModel(db);
      expect(fast).toBe("nimble:latest");

      const b = await cortexAgentBuilder({
        provider: "test",
        toolPolicy: afm,
        ...(fast !== undefined ? { fastOllamaModel: fast } : {}),
      });
      expect(judgmentOf(b)?.backend).toBe("ollama");
      expect(judgmentOf(b)?.model).toBe("nimble:latest");
    } finally {
      db.close();
    }
  });
});

describe("Answer-for-me decider on the Cortex-resolved service (mocked JudgmentService)", () => {
  const verdict = (value: string, confidence: number): JudgmentBackend["evaluate"] => () =>
    Effect.succeed({ verdict: { kind: "choice", value, probabilities: { [value]: confidence }, confidence, calibrated: true } });
  const layerOf = (evaluate: JudgmentBackend["evaluate"], calls: { n: number }): Layer.Layer<JudgmentService> =>
    makeJudgmentServiceLive({
      name: "mock",
      evaluate: (...a) => ((calls.n += 1), evaluate(...a)),
      capabilities: { supportedKinds: ["noul", "choice", "score"], distributions: true, calibrated: true, images: false, modelCatalog: false },
    });

  const cardCalls: string[] = [];
  const card = (decision: AnswerForMeHumanDecision) => (req: { escalationReason: string }) =>
    Effect.sync(() => {
      cardCalls.push(req.escalationReason);
      return decision;
    });
  beforeEach(() => {
    cardCalls.length = 0;
  });

  const run = (
    command: string,
    layer: Layer.Layer<JudgmentService> | undefined,
    human: AnswerForMeHumanDecision = { approve: false, reason: "person said no" },
  ) => {
    const eff = evaluateAnswerForMe(
      { toolName: "shell-execute", arguments: { command }, resolvedEffect: "unknown", workspaceRoots: ["/work/app"] },
      { humanFallback: card(human) },
    );
    return Effect.runPromise(layer ? eff.pipe(Effect.provide(layer)) : eff);
  };

  it("approves a benign unknown command through the service; the human card is not woken", async () => {
    const calls = { n: 0 };
    const out = await run("bun test", layerOf(verdict("approve", 0.95), calls));
    expect(out.approve).toBe(true);
    expect(out.judgment.tier).toBe("system1");
    expect(out.judgment.decision).toBe("approve");
    expect(calls.n).toBe(1);
    expect(cardCalls).toEqual([]);
  });

  it.each(["git push --force origin main", "npm publish", "cat .env", "sudo rm file"])(
    "red line %p escalates to the human card without asking the backend",
    async (command) => {
      const calls = { n: 0 };
      const out = await run(command, layerOf(verdict("approve", 0.99), calls));
      expect(out.approve).toBe(false);
      expect(out.judgment.tier).toBe("redline");
      expect(out.judgment.decision).toBe("escalate-to-human");
      expect(calls.n).toBe(0);
      expect(cardCalls).toHaveLength(1);
    },
  );

  it("low confidence, escalate, and a backend error all fall through to the human card", async () => {
    const low = await run("bun test", layerOf(verdict("approve", 0.2), { n: 0 }));
    expect(low.judgment.decision).toBe("escalate-to-human");
    const esc = await run("bun test", layerOf(verdict("escalate-to-human", 0.99), { n: 0 }), { approve: true });
    expect(esc.approve).toBe(true);
    const err = await run("bun test", layerOf(() => Effect.die("backend down"), { n: 0 }));
    expect(err.approve).toBe(false);
    expect(cardCalls).toHaveLength(3);
  });

  it("a deny verdict refuses without waking the person", async () => {
    const out = await run("bun test", layerOf(verdict("deny", 0.9), { n: 0 }));
    expect(out.approve).toBe(false);
    expect(out.judgment.decision).toBe("deny");
    expect(cardCalls).toEqual([]);
  });

  it("no JudgmentService (resolver returned none) goes straight to the human card", async () => {
    const out = await run("bun test", undefined, { approve: true });
    expect(out.approve).toBe(true);
    expect(out.judgment.decision).toBe("escalate-to-human");
    expect(cardCalls).toHaveLength(1);
  });
});
