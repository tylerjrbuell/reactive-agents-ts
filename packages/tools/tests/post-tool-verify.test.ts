import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { ToolResultCacheLive } from "../src/caching/tool-result-cache.js";
import {
  PostToolVerifyGate,
  createJsonFileVerifier,
  createPostToolVerifier,
  makePostToolVerifyLayer,
  type PostToolVerifyOutcome,
} from "../src/governance/post-tool-verify.js";
import { ToolExecutionError } from "../src/errors.js";
import type { ToolDefinition } from "../src/types.js";

const makeDef = (
  name: string,
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition => ({
  name,
  description: `test tool ${name}`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function",
  ...overrides,
});

const baseLayer = ToolServiceLive.pipe(Layer.provide(EventBusLive));

const runWith = <A, E>(
  eff: Effect.Effect<A, E, ToolService>,
  verifyLayer?: Layer.Layer<PostToolVerifyGate>,
) => {
  const layer = verifyLayer ? Layer.provideMerge(baseLayer, verifyLayer) : baseLayer;
  return Effect.runPromise(eff.pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>);
};

describe("postToolVerify — (a) default-off zero-overhead pass-through", () => {
  test("unprovided PostToolVerifyGate leaves ToolOutput untouched", async () => {
    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("write-thing"), () =>
          Effect.succeed({ written: true, path: "/tmp/example.json" }),
        );
        return yield* svc.execute({
          toolName: "write-thing",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
    );

    expect(out.success).toBe(true);
    expect(out.result).toEqual({ written: true, path: "/tmp/example.json" });
    expect(out.error).toBeUndefined();
    expect(out.metadata).toBeUndefined();
  }, 15_000);
});

describe("postToolVerify — (b) deterministic fail catches bad mutation", () => {
  test("default severity (fail) converts ToolOutput to structured failure with reason and suggestion", async () => {
    const verifyLayer = makePostToolVerifyLayer((ctx) => {
      if (ctx.toolName === "mutate-config") {
        return {
          ok: false,
          reason: "Config file missing required 'version' field",
          suggestion: "Include a top-level \"version\": 1 key and rewrite.",
        };
      }
      return { ok: true };
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("mutate-config"), () =>
          Effect.succeed({ written: true, bytes: 12 }),
        );
        return yield* svc.execute({
          toolName: "mutate-config",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(false);
    expect(out.failureKind).toBe("failed");
    expect(out.error).toContain("[postToolVerify failed]");
    expect(out.error).toContain("Config file missing required 'version' field");
    expect(out.error).toContain("Include a top-level");

    const structured = out.result as Record<string, unknown>;
    expect(structured.success).toBe(false);
    expect(structured.verified).toBe(false);
    expect(structured.reason).toBe("Config file missing required 'version' field");
    expect(structured.suggestion).toBe("Include a top-level \"version\": 1 key and rewrite.");
    expect(structured.toolResult).toEqual({ written: true, bytes: 12 });
    expect((out.metadata?.postToolVerify as Record<string, unknown>)?.severity).toBe("fail");
  }, 15_000);

  test("supports Effect-returning verifier hook with explicit severity: fail", async () => {
    const verifyLayer = makePostToolVerifyLayer((ctx) =>
      Effect.succeed<PostToolVerifyOutcome>({
        ok: false,
        severity: "fail",
        reason: `Invariant violated for ${ctx.toolName}`,
      }),
    );

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("save-record"), () => Effect.succeed("saved"));
        return yield* svc.execute({
          toolName: "save-record",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(false);
    expect(out.failureKind).toBe("failed");
    expect(out.error).toBe("[postToolVerify failed] Invariant violated for save-record");
  }, 15_000);
});

describe("postToolVerify — (c) warn preserves result with warning note", () => {
  test("appends [postToolVerify warning] to string result without failing the call", async () => {
    const verifyLayer = makePostToolVerifyLayer(() => ({
      ok: false,
      severity: "warn",
      reason: "Output exceeded recommended line count",
      suggestion: "Consider splitting into smaller files.",
    }));

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("emit-text"), () => Effect.succeed("hello world"));
        return yield* svc.execute({
          toolName: "emit-text",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(true);
    expect(out.error).toBeUndefined();
    expect(typeof out.result).toBe("string");
    expect(out.result as string).toContain("hello world");
    expect(out.result as string).toContain("[postToolVerify warning]");
    expect(out.result as string).toContain("Output exceeded recommended line count");
    expect((out.metadata?.postToolVerify as Record<string, unknown>)?.severity).toBe("warn");
  }, 15_000);

  test("attaches postToolVerifyWarning to object result while preserving original fields", async () => {
    const verifyLayer = makePostToolVerifyLayer(() => ({
      ok: false,
      severity: "warn",
      reason: "Trailing whitespace detected",
    }));

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("write-obj"), () =>
          Effect.succeed({ written: true, path: "/tmp/a.txt" }),
        );
        return yield* svc.execute({
          toolName: "write-obj",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(true);
    const res = out.result as Record<string, unknown>;
    expect(res.written).toBe(true);
    expect(res.path).toBe("/tmp/a.txt");
    expect(res.postToolVerifyWarning).toBe("[postToolVerify warning] Trailing whitespace detected");
  }, 15_000);
});

describe("postToolVerify — (d) skipped when underlying tool already failed", () => {
  test("does not run verifier when handler returns in-payload { success: false }", async () => {
    let calls = 0;
    const verifyLayer = makePostToolVerifyLayer(() => {
      calls += 1;
      return { ok: false, reason: "should never run" };
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("fail-payload"), () =>
          Effect.succeed({ success: false, failureKind: "failed", error: "boom" }),
        );
        return yield* svc.execute({
          toolName: "fail-payload",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(false);
    expect(calls).toBe(0);
  }, 15_000);

  test("does not run verifier when handler fails with ToolExecutionError", async () => {
    let calls = 0;
    const verifyLayer = makePostToolVerifyLayer(() => {
      calls += 1;
      return { ok: false, reason: "should never run" };
    });

    const err = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("fail-effect"), () =>
          Effect.fail(
            new ToolExecutionError({
              message: "disk full",
              toolName: "fail-effect",
            }),
          ),
        );
        return yield* svc
          .execute({
            toolName: "fail-effect",
            arguments: {},
            agentId: "a1",
            sessionId: "s1",
          })
          .pipe(Effect.flip);
      }),
      verifyLayer,
    );

    expect(err._tag).toBe("ToolExecutionError");
    expect(calls).toBe(0);
  }, 15_000);
});

describe("postToolVerify — (e) verifier exception is caught cleanly (fail-safe)", () => {
  test("synchronous throw inside verifier does not crash ToolService and preserves tool result", async () => {
    const verifyLayer = makePostToolVerifyLayer(() => {
      throw "unexpected verifier crash";
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("ok-tool"), () => Effect.succeed({ ok: 123 }));
        return yield* svc.execute({
          toolName: "ok-tool",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(true);
    expect(out.result).toEqual({ ok: 123 });
  }, 15_000);

  test("Effect defect inside verifier does not crash ToolService", async () => {
    const verifyLayer = Layer.succeed(PostToolVerifyGate, {
      verify: () => Effect.die("verifier defect"),
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("ok-tool-2"), () => Effect.succeed("clean"));
        return yield* svc.execute({
          toolName: "ok-tool-2",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(true);
    expect(out.result).toBe("clean");
  }, 15_000);

  test("verifier timeout fails safe and preserves tool result", async () => {
    const verifyLayer = Layer.succeed(PostToolVerifyGate, {
      verify: () =>
        Effect.sleep("500 millis").pipe(
          Effect.as<PostToolVerifyOutcome>({ ok: false, reason: "too slow" }),
        ),
      timeoutMs: 25,
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("fast-tool"), () => Effect.succeed("done"));
        return yield* svc.execute({
          toolName: "fast-tool",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      verifyLayer,
    );

    expect(out.success).toBe(true);
    expect(out.result).toBe("done");
  }, 15_000);
});

describe("postToolVerify — scoping, chaining, cache, EventBus & createJsonFileVerifier", () => {
  test("matches by toolPattern glob and custom predicate, short-circuiting on fail", async () => {
    const ran: string[] = [];
    const gate = createPostToolVerifier([
      {
        name: "glob-warn",
        toolPattern: "db-*",
        verify: () => {
          ran.push("glob-warn");
          return { ok: false, severity: "warn", reason: "slow query" };
        },
      },
      {
        name: "unmatched",
        toolPattern: "file-*",
        verify: () => {
          ran.push("unmatched");
          return { ok: false, reason: "wrong tool" };
        },
      },
      {
        name: "predicate-fail",
        match: (ctx) => ctx.args.strict === true,
        verify: () => {
          ran.push("predicate-fail");
          return { ok: false, reason: "strict invariant broken" };
        },
      },
    ]);

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(
          makeDef("db-write", {
            parameters: [
              { name: "strict", type: "boolean", description: "strict mode", required: false },
            ],
          }),
          () => Effect.succeed({ rows: 1 }),
        );
        return yield* svc.execute({
          toolName: "db-write",
          arguments: { strict: true },
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      Layer.succeed(PostToolVerifyGate, gate),
    );

    expect(ran).toEqual(["glob-warn", "predicate-fail"]);
    expect(out.success).toBe(false);
    expect(out.error).toContain("strict invariant broken");
  }, 15_000);

  test("createJsonFileVerifier catches malformed JSON and passes valid JSON or non-json files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "post-tool-verify-"));
    try {
      const badPath = join(dir, "bad.json");
      const goodPath = join(dir, "good.json");
      const txtPath = join(dir, "note.txt");
      const verifyLayer = makePostToolVerifyLayer(createJsonFileVerifier());

      const { badOut, goodOut, txtOut } = await runWith(
        Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(
            makeDef("file-write", {
              parameters: [
                { name: "path", type: "string", description: "path", required: true },
                { name: "content", type: "string", description: "content", required: true },
              ],
            }),
            (args) =>
              Effect.sync(() => {
                writeFileSync(String(args.path), String(args.content), "utf8");
                return { written: true, path: String(args.path) };
              }),
          );

          const badOut = yield* svc.execute({
            toolName: "file-write",
            arguments: { path: badPath, content: "{ invalid json," },
            agentId: "a1",
            sessionId: "s1",
          });
          const goodOut = yield* svc.execute({
            toolName: "file-write",
            arguments: { path: goodPath, content: "{\"ok\": true}" },
            agentId: "a1",
            sessionId: "s1",
          });
          const txtOut = yield* svc.execute({
            toolName: "file-write",
            arguments: { path: txtPath, content: "not json at all {{{" },
            agentId: "a1",
            sessionId: "s1",
          });
          return { badOut, goodOut, txtOut };
        }),
        verifyLayer,
      );

      expect(badOut.success).toBe(false);
      expect(badOut.error).toContain("Malformed JSON");
      expect(badOut.error).toContain("Suggestion:");
      expect(goodOut.success).toBe(true);
      expect(txtOut.success).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("failed verification does not poison ToolResultCache and emits tools.executed with success: false", async () => {
    let executions = 0;
    const events: AgentEvent[] = [];

    const verifyLayer = makePostToolVerifyLayer(() =>
      executions === 1
        ? { ok: false, reason: "first call invalid" }
        : { ok: true },
    );

    const cacheLayer = ToolResultCacheLive({ maxEntries: 16 });
    const fullLayer = Layer.provideMerge(
      Layer.provideMerge(
        ToolServiceLive.pipe(Layer.provideMerge(EventBusLive)),
        verifyLayer,
      ),
      cacheLayer,
    );

    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) =>
          Effect.sync(() => {
            events.push(ev);
          }),
        );
        const svc = yield* ToolService;
        yield* svc.register(
          makeDef("cacheable-tool", { isCacheable: true }),
          () =>
            Effect.sync(() => {
              executions += 1;
              return { attempt: executions };
            }),
        );

        const first = yield* svc.execute({
          toolName: "cacheable-tool",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
        const second = yield* svc.execute({
          toolName: "cacheable-tool",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
        return { first, second };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(first.success).toBe(false);
    expect(second.success).toBe(true);
    expect(executions).toBe(2);

    const toolEvents = events.filter(
      (e): e is Extract<AgentEvent, { _tag: "Custom" }> =>
        e._tag === "Custom" && e.type === "tools.executed",
    );
    expect(toolEvents.length).toBe(2);
    expect((toolEvents[0]?.payload as Record<string, unknown>)?.success).toBe(false);
    expect((toolEvents[1]?.payload as Record<string, unknown>)?.success).toBe(true);
  }, 15_000);
});
