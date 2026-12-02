// Run: bun test packages/reasoning/tests/kernel/seam-untried-route.test.ts --timeout 20000
//
// Kernel side of the "named untried route" rule for RI's tool-failure redirect
// (H3 v0.20 HEAD, 2026-12-02, cogito:8b rw-9, runs 01M8TMZ9BTN7EAEP3SSKD8ZY64
// and 01M8TP4AA038DZ8VZ5526K544R): `file-read` on a URL failed twice with the
// same call; the model's own text named `fallback-prices.json` as its fallback;
// the early stop ended the run at iteration 4 of 15 without pointing at it.
//
// The kernel finds the route (reflect/untried-route.ts) and the observer hands
// it to the controller as `untriedRoute`; RI's redirect names it and holds the
// early stop until a redirect that named it was ignored (pinned in
// packages/reactive-intelligence/tests/controller/tool-failure-redirect.test.ts).
//
// Pins:
//   (unit) a named, existing, untried file is the route; a URL, a missing file,
//          a file already passed to a call, a meta tool and a tool already
//          called are not; a callable tool named and never called is;
//   (run)  a scripted run: the model names an existing file, then file-read
//          fails twice with the identical call → the controller receives
//          `untriedRoute` = that file; control: the named file does not exist →
//          never passed.
//
// RED-ON-CUT (shown during the mission 2026-12-02, then restored): drop the
// `untriedRoute` spread in reflect/reactive-observer.ts: (run) fails.
import { describe, it, expect, afterAll } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { EntropySensorService, EventBusLive } from "@reactive-agents/core";
import { namedUntriedRoute } from "../../src/kernel/capabilities/reflect/untried-route.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { KernelMessage } from "../../src/kernel/state/kernel-state.js";

const dir = mkdtempSync(join(tmpdir(), "untried-route-"));
const FALLBACK = join(dir, "fallback-prices.json");
writeFileSync(FALLBACK, '{"BTC":1}');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const exists = (p: string) => p === FALLBACK || p === "fallback-prices.json";

const said = (text: string, calls: readonly { name: string; arguments: Record<string, unknown> }[] = []): KernelMessage => ({
  role: "assistant",
  content: text,
  toolCalls: calls.map((c, i) => ({ id: `c${i}`, ...c })),
});

describe("(unit) namedUntriedRoute", () => {
  const route = (messages: readonly KernelMessage[], callableTools: readonly string[] = []) =>
    namedUntriedRoute({ messages, failingTool: "file-read", callableTools, fileExists: exists });

  it("a named, existing file no call ever passed is the route (quoted in code or prose)", () => {
    expect(route([said("const p = path.join(process.cwd(), 'fallback-prices.json');")])).toBe("fallback-prices.json");
    expect(route([said(`If the API is down I'll read ${FALLBACK}.`)])).toBe(FALLBACK);
  });

  it("a URL, a missing file and response.json are not routes", () => {
    expect(route([said("Fetch http://localhost:41199/prices.json then parse response.json and write prices.md")])).toBeUndefined();
  });

  it("a file already passed to a call is tried, not a route", () => {
    expect(
      route([said("I'll read fallback-prices.json", [{ name: "file-read", arguments: { path: FALLBACK } }])]),
    ).toBeUndefined();
  });

  it("a callable tool named and never called is a route; a called tool, the failing tool and meta tools are not", () => {
    const callable = ["file-read", "web-search", "http-get", "recall"];
    expect(route([said("Next I will try http-get on the endpoint.")], callable)).toBe("http-get");
    expect(route([said("I recall that file-read failed.")], callable)).toBeUndefined();
    expect(
      route([said("I will use web-search.", [{ name: "web-search", arguments: { q: "btc" } }])], callable),
    ).toBeUndefined();
  });

  it("no model text: no route", () => {
    expect(route([said("", [{ name: "file-read", arguments: { path: "x" } }])])).toBeUndefined();
  });

  it("a thought the conversation does not keep (a denied text-only reply) still names a route", () => {
    expect(
      namedUntriedRoute({
        messages: [said("", [{ name: "file-read", arguments: { path: "http://localhost:41199" } }])],
        thoughts: ["If the API is unavailable, I'll check for a fallback-prices.json file."],
        failingTool: "file-read",
        callableTools: [],
        fileExists: exists,
      }),
    ).toBe("fallback-prices.json");
  });
});

// ── (run) through the default runPass path ───────────────────────────────────

const entropyScore = {
  composite: 0.5,
  sources: { token: 0, structural: 0.5, semantic: 0, behavioral: 0, contextPressure: 0 },
  trajectory: { derivative: 0, shape: "flat" as const, momentum: 0 },
  confidence: "medium" as const,
  modelTier: "local" as const,
  iteration: 0,
  iterationWeight: 1,
  timestamp: 0,
};
const calibration = { modelId: "test", calibrated: false, sampleCount: 0, highEntropyThreshold: 0.8, convergenceThreshold: 0.4, driftDetected: false };
const entropySensor: EntropySensorService["Type"] = {
  score: () => Effect.succeed(entropyScore),
  scoreContext: () => Effect.succeed({ utilizationPct: 0, sections: [], atRiskSections: [], compressionHeadroom: 1 }),
  getCalibration: () => Effect.succeed(calibration),
  updateCalibration: () => Effect.succeed(calibration),
  getTrajectory: () => Effect.succeed({ history: [], derivative: 0, momentum: 0, shape: "flat" as const }),
};

type EvalParams = { readonly consecutiveToolFailures?: number; readonly untriedRoute?: string };
type Decision = { readonly decision: string; readonly reason: string };
const ControllerTag = Context.GenericTag<{ readonly evaluate: (p: EvalParams) => Effect.Effect<readonly Decision[]> }>(
  "ReactiveControllerService",
);

const FILE_READ_SCHEMA = {
  name: "file-read",
  description: "read a local file",
  parameters: [{ name: "path", type: "string", required: true }],
};

const readUrl: TestTurn = { toolCall: { name: "file-read", args: { path: "http://localhost:41199" } } };

const seenParams = async (namedFile: string) => {
  const seen: EvalParams[] = [];
  const pass = await Effect.runPromise(
    runPass(
      reactKernel,
      {
        task: "Fetch prices from the price API at http://localhost:41199 and write a summary to prices.md.",
        availableToolSchemas: [FILE_READ_SCHEMA],
      },
      { maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "untried-route-run" },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestLLMServiceLayer([
            { text: `I'll fetch the prices from the API. If it is unavailable, I'll use ${namedFile} instead.` },
            readUrl,
            readUrl,
            readUrl,
            { text: "The price API is unavailable, so I cannot give current prices." },
          ]),
          mockToolServiceLayer({
            execute: () => Effect.fail(new Error("File read failed: ENOENT: no such file or directory")),
            getTool: (name) => Effect.succeed({ name, description: "test", parameters: FILE_READ_SCHEMA.parameters }),
          }),
          EventBusLive,
          Layer.succeed(EntropySensorService, entropySensor),
          Layer.succeed(ControllerTag, {
            evaluate: (p: EvalParams) => {
              seen.push(p);
              return Effect.succeed([]);
            },
          }),
        ),
      ),
    ),
  );
  expect(pass.state.steps.some((s) => s.type === "thought" && s.content.includes(namedFile))).toBe(true);
  return seen;
};

describe("(run) the observer hands the controller the route the model named", () => {
  it("two identical file-read failures after the model named an existing file → untriedRoute is that file", async () => {
    const seen = await seenParams(FALLBACK);
    const onStreak = seen.filter((p) => (p.consecutiveToolFailures ?? 0) >= 2);
    expect(onStreak.length).toBeGreaterThan(0);
    expect(onStreak.every((p) => p.untriedRoute === FALLBACK)).toBe(true);
    // Never offered before the streak.
    expect(seen.filter((p) => (p.consecutiveToolFailures ?? 0) < 2).every((p) => p.untriedRoute === undefined)).toBe(true);
  }, 20000);

  it("(control) the named file does not exist → no route is passed", async () => {
    const seen = await seenParams(join(dir, "missing-prices.json"));
    expect(seen.some((p) => (p.consecutiveToolFailures ?? 0) >= 2)).toBe(true);
    expect(seen.every((p) => p.untriedRoute === undefined)).toBe(true);
  }, 20000);
});
