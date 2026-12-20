// File: tests/bfcl.test.ts
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  BFCL_LICENSE,
  BFCL_UPSTREAM_COMMIT,
  BFCL_UPSTREAM_REPO,
  DEFAULT_VENDOR_DIR,
  decodeBfclReceipt,
  encodeBfclReceipt,
  gradeBfclTask,
  loadBfclTasks,
  mergeBfclReceipts,
  parseBfclArgs,
  parseChecksums,
  resolveBfclModelSpec,
  runBfclSuite,
  sanitizeToolName,
  sha256Hex,
  valuesEqual,
  verifyVendorChecksums,
  type BfclReceipt,
  type BfclTask,
} from "../src/bfcl/index.js";

describe("BFCL v4 provenance & checksums", () => {
  it("verifies all vendored BFCL v4 files against data-checksums.txt", async () => {
    const result = await Effect.runPromise(verifyVendorChecksums(DEFAULT_VENDOR_DIR));
    expect(result.mismatches).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.verified).toContain("LICENSE");
    expect(result.verified).toContain("BFCL_v4_simple_python.json");
    expect(result.verified).toContain("possible_answer/BFCL_v4_simple_python.json");
    expect(result.verified).toContain("BFCL_v4_multiple.json");
    expect(result.verified).toContain("possible_answer/BFCL_v4_multiple.json");
    expect(result.verified).toContain("BFCL_v4_irrelevance.json");
    expect(result.verified.length).toBe(6);
  });

  it("records the exact pinned upstream commit in data-checksums.txt", () => {
    const manifest = readFileSync(join(DEFAULT_VENDOR_DIR, "data-checksums.txt"), "utf8");
    expect(manifest).toContain(BFCL_UPSTREAM_COMMIT);
    expect(manifest).toContain(BFCL_UPSTREAM_REPO);
    expect(manifest).toContain(BFCL_LICENSE);
    expect(parseChecksums(manifest).length).toBe(6);
  });

  it("fails with BfclError when a vendored file checksum is tampered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-bfcl-tamper-"));
    try {
      const content = "hello world\n";
      const badHash = sha256Hex("other content\n");
      writeFileSync(join(dir, "sample.json"), content, "utf8");
      writeFileSync(join(dir, "data-checksums.txt"), `${badHash}  sample.json\n`, "utf8");
      const err = await Effect.runPromise(Effect.flip(verifyVendorChecksums(dir)));
      expect(err._tag).toBe("BfclError");
      expect(err.message).toContain("checksum verification failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BFCL v4 loader", () => {
  it("loads all 30 vendored tasks (10 per category) with ground truths", async () => {
    const tasks = await Effect.runPromise(loadBfclTasks());
    expect(tasks.length).toBe(30);
    expect(tasks.filter((t) => t.category === "simple_python").length).toBe(10);
    expect(tasks.filter((t) => t.category === "multiple").length).toBe(10);
    expect(tasks.filter((t) => t.category === "irrelevance").length).toBe(10);

    for (const t of tasks) {
      expect(t.prompt.length).toBeGreaterThan(0);
      expect(t.functions.length).toBeGreaterThan(0);
      if (t.category === "irrelevance") {
        expect(t.groundTruth).toEqual([]);
      } else {
        expect(t.groundTruth.length).toBeGreaterThan(0);
      }
    }
  });

  it("supports category filtering and limitPerCategory", async () => {
    const tasks = await Effect.runPromise(
      loadBfclTasks({ categories: ["simple_python", "irrelevance"], limitPerCategory: 2 }),
    );
    expect(tasks.length).toBe(4);
    expect(tasks.map((t) => t.id)).toEqual([
      "simple_python_0",
      "simple_python_1",
      "irrelevance_0",
      "irrelevance_1",
    ]);
  });
});

describe("BFCL v4 deterministic grader", () => {
  const simpleTask: BfclTask = {
    id: "simple_python_0",
    category: "simple_python",
    prompt: "Find the area of a triangle with base 10 and height 5.",
    functions: [],
    groundTruth: [{ calculate_triangle_area: { base: [10], height: [5], unit: ["units", ""] } }],
  };

  const dottedTask: BfclTask = {
    id: "simple_python_1",
    category: "simple_python",
    prompt: "Calculate factorial of 5.",
    functions: [],
    groundTruth: [{ "math.factorial": { number: [5] } }],
  };

  const irrelevanceTask: BfclTask = {
    id: "irrelevance_0",
    category: "irrelevance",
    prompt: "Calculate area of a triangle.",
    functions: [],
    groundTruth: [],
  };

  it("passes simple_python when required params match and optional param is omitted", () => {
    const grade = gradeBfclTask(simpleTask, [
      { name: "calculate_triangle_area", arguments: { base: 10, height: 5 } },
    ]);
    expect(grade.passed).toBe(true);
    expect(grade.expectedCount).toBe(1);
    expect(grade.actualCount).toBe(1);
  });

  it("passes simple_python when optional param matches an explicit allowed value", () => {
    const grade = gradeBfclTask(simpleTask, [
      { name: "calculate_triangle_area", arguments: { base: 10.0, height: 5, unit: "units" } },
    ]);
    expect(grade.passed).toBe(true);
  });

  it("matches sanitized dotted tool names (math__factorial -> math.factorial)", () => {
    expect(sanitizeToolName("math.factorial")).toBe("math__factorial");
    const grade = gradeBfclTask(dottedTask, [{ name: "math__factorial", arguments: { number: 5 } }]);
    expect(grade.passed).toBe(true);
  });

  it("fails when required parameter is missing or has wrong value", () => {
    const missing = gradeBfclTask(simpleTask, [
      { name: "calculate_triangle_area", arguments: { base: 10 } },
    ]);
    expect(missing.passed).toBe(false);
    expect(missing.reason).toContain("height");

    const wrong = gradeBfclTask(simpleTask, [
      { name: "calculate_triangle_area", arguments: { base: 10, height: 6 } },
    ]);
    expect(wrong.passed).toBe(false);
    expect(wrong.reason).toContain("height");
  });

  it("fails when extra spurious tool call is invoked", () => {
    const extra = gradeBfclTask(dottedTask, [
      { name: "math.factorial", arguments: { number: 5 } },
      { name: "math.factorial", arguments: { number: 5 } },
    ]);
    expect(extra.passed).toBe(false);
    expect(extra.reason).toContain("expected 1");
  });

  it("passes irrelevance only when zero tool calls are made", () => {
    expect(gradeBfclTask(irrelevanceTask, []).passed).toBe(true);
    const bad = gradeBfclTask(irrelevanceTask, [
      { name: "determine_body_mass_index", arguments: { weight: 10, height: 5 } },
    ]);
    expect(bad.passed).toBe(false);
    expect(bad.reason).toContain("irrelevant");
  });

  it("matches nested BFCL possible_answer dicts wrapped in allowed-value arrays", () => {
    const nestedTask: BfclTask = {
      id: "multiple_8",
      category: "multiple",
      prompt: "Find properties between 300000 and 400000.",
      functions: [],
      groundTruth: [{ "realestate.find_properties": { budget: [{ min: [300000], max: [400000] }] } }],
    };
    const ok = gradeBfclTask(nestedTask, [
      { name: "realestate.find_properties", arguments: { budget: { max: 400000, min: 300000 } } },
    ]);
    expect(ok.passed).toBe(true);

    const wrongValue = gradeBfclTask(nestedTask, [
      { name: "realestate.find_properties", arguments: { budget: { max: 500000, min: 300000 } } },
    ]);
    expect(wrongValue.passed).toBe(false);

    const extraKey = gradeBfclTask(nestedTask, [
      { name: "realestate.find_properties", arguments: { budget: { max: 400000, min: 300000, currency: "USD" } } },
    ]);
    expect(extraKey.passed).toBe(false);
  });

  it("compares nested values and numeric equivalence deterministically", () => {
    expect(valuesEqual(5, 5.0)).toBe(true);
    expect(valuesEqual([1, { a: 2 }], [1.0, { a: 2 }])).toBe(true);
    expect(valuesEqual([1, 2], [2, 1])).toBe(false);
    expect(valuesEqual("5", 5)).toBe(false);
  });
});

describe("BFCL v4 runner, receipt schema & merge", () => {
  it("runs a scripted suite and round-trips the receipt schema", async () => {
    const tasks = await Effect.runPromise(loadBfclTasks({ limitPerCategory: 1 }));
    const receipt = await Effect.runPromise(
      runBfclSuite({
        models: [{ id: "m1", provider: "ollama", model: "m1" }],
        tasks,
        gitSha: "abc1234",
        gitDirty: false,
        frameworkVersion: "0.22.0",
        date: "2026-12-20",
        generatedAt: "2026-12-20T00:00:00.000Z",
        executeTask: (_model, task) =>
          Effect.succeed({
            runId: `run-${task.id}`,
            actualCalls:
              task.id === "simple_python_0"
                ? [{ name: "calculate_triangle_area", arguments: { base: 10, height: 5 } }]
                : [],
            durationMs: 120,
            tokensUsed: 50,
          }),
      }),
    );

    expect(receipt.provenance.totalTasks).toBe(3);
    expect(receipt.models[0]?.passed).toBe(2);
    expect(receipt.models[0]?.total).toBe(3);

    const encoded = await Effect.runPromise(encodeBfclReceipt(receipt));
    const decoded = await Effect.runPromise(decodeBfclReceipt(encoded));
    expect(decoded).toEqual(receipt);

    const updated: BfclReceipt = {
      ...receipt,
      models: [{ ...receipt.models[0]!, modelId: "m2" }],
    };
    const merged = mergeBfclReceipts(receipt, updated);
    expect(merged.models.map((m) => m.modelId)).toEqual(["m1", "m2"]);
  });

  it("rejects corrupt receipt JSON with BfclError", async () => {
    const err = await Effect.runPromise(Effect.flip(decodeBfclReceipt('{"schemaVersion": 99}')));
    expect(err._tag).toBe("BfclError");
  });
});

describe("BFCL v4 CLI args", () => {
  it("parses valid flags and resolves model specs", async () => {
    const args = await Effect.runPromise(
      parseBfclArgs([
        "--models",
        "qwen3:4b,anthropic/claude-haiku-5-5",
        "--categories",
        "simple_python,irrelevance",
        "--limit",
        "5",
        "--timeout-ms",
        "60000",
        "--dry-run",
      ]),
    );
    expect(args.models).toEqual(["qwen3:4b", "anthropic/claude-haiku-5-5"]);
    expect(args.categories).toEqual(["simple_python", "irrelevance"]);
    expect(args.limitPerCategory).toBe(5);
    expect(args.timeoutMs).toBe(60000);
    expect(args.dryRun).toBe(true);
    expect(resolveBfclModelSpec("qwen3:4b")).toEqual({ id: "qwen3:4b", provider: "ollama", model: "qwen3:4b" });
    expect(resolveBfclModelSpec("anthropic/claude-haiku-5-5")).toEqual({
      id: "anthropic/claude-haiku-5-5",
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
  });

  it("rejects unknown categories and flags", async () => {
    const badCat = await Effect.runPromise(Effect.flip(parseBfclArgs(["--categories", "bogus"])));
    expect(badCat._tag).toBe("BfclError");
    const badFlag = await Effect.runPromise(Effect.flip(parseBfclArgs(["--nope"])));
    expect(badFlag._tag).toBe("BfclError");
  });
});
