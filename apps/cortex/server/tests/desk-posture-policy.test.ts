// Run: bun test apps/cortex/server/tests/desk-posture-policy.test.ts --timeout 30000
//
// A desk run that chose a Tool Posture builds the same gate chat does (`postureGateOf`), and a
// configured `approvalPolicy.answerForMe` reaches the framework. Judge backend: a local node:http
// stub that accepts a request and never answers (no model server involved).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { applySchema } from "../db/schema.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexRunnerService, CortexRunnerServiceLive, launchParamsToBuildParams, type LaunchParams } from "../services/runner-service.js";
import { runBodyToLaunchParams } from "../api/runs.js";
import { chatPostureParams } from "../services/chat-tool-params.js";
import { answerForMeOf, effectiveApprovalPolicy } from "../services/approval-policy.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { deskPostureGate } from "../services/tool-posture.js";

let root: string;
const servers: Server[] = [];
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-desk-posture-"));
});
afterAll(() => {
  for (const s of servers) s.close();
  rmSync(root, { recursive: true, force: true });
});

const startHangingJudge = (): Promise<{ readonly url: string; readonly requests: () => number }> =>
  new Promise((resolve) => {
    let requests = 0;
    const server = createServer((req, res) => {
      requests += 1; // accept, never answer
      req.resume();
      res.on("error", () => undefined);
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, requests: () => requests });
    });
  });

describe("deskPostureGate / launchParamsToBuildParams", () => {
  const base: LaunchParams = {
    prompt: "p",
    provider: "test",
    tools: ["shell-execute"],
    approvalPolicy: { mode: "detach", tools: ["file-write"] },
  };

  it("a run with no posture, or the legacy explicit one, builds exactly as before: no toolPolicy", () => {
    const plain = launchParamsToBuildParams(base, "test", []);
    expect(plain.toolPolicy).toBeUndefined();
    expect(plain.approvalPolicy).toEqual(base.approvalPolicy);
    expect(plain.terminalShellReadOnly).toBeUndefined();
    expect(launchParamsToBuildParams({ ...base, toolPosture: "explicit" }, "test", [])).toEqual(plain);
    expect(deskPostureGate(undefined)).toBeUndefined();
    expect(deskPostureGate("explicit")).toBeUndefined();
  });

  it("answer-for-me gets chat's toolPolicy and keeps the run's approval policy; nothing else changes", () => {
    const plain = launchParamsToBuildParams(base, "test", []);
    const afm = launchParamsToBuildParams({ ...base, toolPosture: "answer-for-me" }, "test", []);
    const catalogDb = new Database(":memory:");
    applySchema(catalogDb);
    const chat = chatPostureParams({ provider: "test", toolPosture: "answer-for-me" }, catalogDb);
    expect(afm.toolPolicy).toEqual(chat.toolPolicy);
    expect(afm.toolPolicy?.tools?.posture).toBe("answer-for-me");
    const { toolPolicy: _gate, ...rest } = afm;
    expect(rest).toEqual(plain);
  });

  it("read-only denies: its toolPolicy, no approval gate, a read-only shell (as chat's bundle)", () => {
    const ro = launchParamsToBuildParams({ ...base, toolPosture: "read-only" }, "test", []);
    expect(ro.toolPolicy?.tools?.posture).toBe("read-only");
    expect(ro.toolPolicy?.tools?.defaultAction).toBe("deny");
    expect(ro.approvalPolicy).toBeUndefined();
    expect(ro.terminalShellReadOnly).toBe(true);
  });

  it("POST /api/runs body -> launch -> build carries the posture and the judge options", () => {
    const launch = runBodyToLaunchParams(
      { prompt: "p", toolPosture: "answer-for-me", approvalPolicy: { mode: "detach", answerForMe: { timeoutMs: 1000 } } } as never,
      undefined,
    );
    expect(launch.toolPosture).toBe("answer-for-me");
    const built = launchParamsToBuildParams(launch, "test", []);
    expect(built.toolPolicy?.tools?.posture).toBe("answer-for-me");
    expect(built.approvalPolicy?.answerForMe).toEqual({ timeoutMs: 1000 });
  });
});

describe("approvalPolicy.answerForMe normalisation", () => {
  it("is kept field by field, with unsafe or malformed fields dropped", () => {
    expect(
      answerForMeOf({
        approvalPolicy: {
          answerForMe: { timeoutMs: 1000, model: " m ", minConfidence: 2, allowedEffects: ["unknown", "bogus"], allowRedLineAutoApprove: true, system1Only: "yes" },
        },
      }),
    ).toEqual({ timeoutMs: 1000, model: "m", allowedEffects: ["unknown"] });
    expect(answerForMeOf({ approvalPolicy: { answerForMe: { timeoutMs: -5 } } })).toBeUndefined();
    expect(answerForMeOf({})).toBeUndefined();
  });

  it("survives a rule-less policy through normalise and effectiveApprovalPolicy", () => {
    const stored = normalizeCortexAgentConfig({ provider: "test", approvalPolicy: { answerForMe: { timeoutMs: 1000 } } });
    expect(stored.approvalPolicy).toEqual({ answerForMe: { timeoutMs: 1000 } });
    expect(effectiveApprovalPolicy(stored)).toEqual({ mode: "detach", answerForMe: { timeoutMs: 1000 } });
    expect(effectiveApprovalPolicy({ approvalPolicy: { mode: "block", tools: ["x"], answerForMe: { timeoutMs: 9 } } })).toEqual({
      mode: "block",
      tools: ["x"],
      answerForMe: { timeoutMs: 9 },
    });
  });
});

describe("a desk run through the real runner", () => {
  const harness = () => {
    const runDb = new Database(":memory:");
    applySchema(runDb);
    const seen: string[] = [];
    const ingest = Layer.succeed(CortexIngestService, {
      handleEvent: (_agentId, _runId, msg) => Effect.sync(() => void seen.push(JSON.stringify(msg))),
      getSubscriberCount: () => Effect.succeed(0),
    });
    const layer = CortexRunnerServiceLive.pipe(Layer.provide(Layer.merge(CortexStoreServiceLive(runDb), ingest)));
    return { layer, seen };
  };
  const shellRun = (target: string, workspace: string, judgeUrl: string, extra: Partial<LaunchParams>): LaunchParams =>
    ({
      provider: "test",
      prompt: "write the desk file",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["shell-execute"],
      workspace,
      judgment: { enabled: true, backend: "ollama", model: "x", baseUrl: judgeUrl },
      testScenario: [{ toolCall: { name: "shell-execute", args: { command: `touch ${target}` } } }, { text: "done" }],
      ...extra,
    }) as LaunchParams;

  const waitUntil = <A>(probe: Effect.Effect<A>, ok: (a: A) => boolean) =>
    Effect.gen(function* () {
      let last = yield* probe;
      for (let i = 0; i < 160 && !ok(last); i++) {
        yield* Effect.sleep("50 millis");
        last = yield* probe;
      }
      return last;
    });

  it("posture answer-for-me asks the judge, then holds for a person at the configured deadline", async () => {
    const judge = await startHangingJudge();
    const workspace = mkdtempSync(join(root, "ws-afm-"));
    const target = join(workspace, "afm.txt");
    const { layer, seen } = harness();
    const program = Effect.gen(function* () {
      const runner = yield* CortexRunnerService;
      const startedAt = Date.now();
      yield* runner.start(
        shellRun(target, workspace, judge.url, {
          toolPosture: "answer-for-me",
          approvalPolicy: { mode: "detach", answerForMe: { timeoutMs: 1000 } },
        }),
      );
      const listed = yield* waitUntil(runner.listPendingApprovals(), (l) => l.length > 0);
      const cardAfterMs = Date.now() - startedAt;
      expect(listed.map((r) => r.toolName)).toEqual(["shell-execute"]);
      expect(judge.requests()).toBeGreaterThan(0);
      // The framework's Ollama default is 10s: a card by 1s + 2s shows the configured deadline applied.
      expect(cardAfterMs).toBeLessThan(3_000);
      expect(existsSync(target)).toBe(false);
      expect(seen.join("\n")).toContain("timed out after 1000ms");
      yield* runner.denyApproval(listed[0]!.runId as never, "no");
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(existsSync(target)).toBe(false);
  }, 30_000);

  it("a run with an approval policy and no posture never asks the judge: the card is immediate", async () => {
    const judge = await startHangingJudge();
    const workspace = mkdtempSync(join(root, "ws-none-"));
    const target = join(workspace, "none.txt");
    const { layer, seen } = harness();
    const program = Effect.gen(function* () {
      const runner = yield* CortexRunnerService;
      yield* runner.start(shellRun(target, workspace, judge.url, { approvalPolicy: { mode: "detach", tools: ["shell-execute"] } }));
      const listed = yield* waitUntil(runner.listPendingApprovals(), (l) => l.length > 0);
      expect(listed.map((r) => r.toolName)).toEqual(["shell-execute"]);
      // Other judgment uses may call the backend; the approval judge must not have judged this call.
      expect(seen.join("\n")).not.toContain("approval judge");
      yield* runner.denyApproval(listed[0]!.runId as never, "no");
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(existsSync(target)).toBe(false);
  }, 30_000);

  it("posture read-only refuses the write: no approval is asked, the file is never written, the run ends", async () => {
    const judge = await startHangingJudge(); // only so the run has a judgment backend; read-only never asks a person
    const workspace = mkdtempSync(join(root, "ws-ro-"));
    const target = join(workspace, "ro.txt");
    const { layer } = harness();
    const program = Effect.gen(function* () {
      const runner = yield* CortexRunnerService;
      const { runId } = yield* runner.start(shellRun(target, workspace, judge.url, { toolPosture: "read-only" }));
      const active = yield* waitUntil(runner.getActive(), (a) => !a.has(runId));
      expect(active.has(runId)).toBe(false);
      expect(yield* runner.listPendingApprovals()).toEqual([]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(existsSync(target)).toBe(false);
  }, 30_000);
});
