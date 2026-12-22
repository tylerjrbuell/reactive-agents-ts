import { describe, it, expect } from "bun:test";
import { Effect, Schema } from "effect";
import { toSchemaContract } from "@reactive-agents/reasoning";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { deriveObjectFromAnswer, extractObjectFromAnswer } from "./extract-object.js";
import { toOutputSchemaContract } from "./json-schema-contract.js";
import { withObjectFailure } from "./derive-outcome.js";
import type { TrustReceipt } from "@reactive-agents/core";
import type { AgentOutcome } from "../../builder/agent-result.js";

describe("extractObjectFromAnswer", () => {
  const contract = toSchemaContract(Schema.Struct({ city: Schema.String }));

  it("returns typed object on success (native JSON path)", async () => {
    // TestLLMServiceLayer has nativeJsonMode=true; completeStructured() returns
    // the json turn directly without JSON.parse, satisfying the contract.
    const llm = TestLLMServiceLayer([{ json: { city: "Paris" } }]);
    const r = await Effect.runPromise(
      extractObjectFromAnswer({
        contract,
        finalAnswer: "The city is Paris",
        onParseFail: "degrade",
      }).pipe(Effect.provide(llm)),
    );
    expect(r.object).toEqual({ city: "Paris" });
    expect(r.objectError).toBeUndefined();
  });

  it("degrades on failure (onParseFail: degrade)", async () => {
    // "garbage" text: native completeStructured JSON.parse throws (caught+nulled),
    // then prompt path complete() returns "garbage" — JSON extraction fails all retries.
    const llm = TestLLMServiceLayer([{ text: "garbage" }]);
    const r = await Effect.runPromise(
      extractObjectFromAnswer({
        contract,
        finalAnswer: "garbage",
        onParseFail: "degrade",
        // maxRetries is not exposed here; extractStructuredOutput defaults to 2
        // but that's fine — all retries will fail on "garbage"
      }).pipe(Effect.provide(llm)),
    );
    expect(r.object).toBeUndefined();
    expect(r.objectError).toBeDefined();
  });

  it("fails with StructuredOutputError when onParseFail is throw", async () => {
    const llm = TestLLMServiceLayer([{ text: "garbage" }]);
    // Use Effect.flip so the typed error becomes the success channel — avoids
    // FiberFailure wrapping that Effect.runPromise applies to failures.
    const err = await Effect.runPromise(
      extractObjectFromAnswer({
        contract,
        finalAnswer: "garbage",
        onParseFail: "throw",
      }).pipe(
        Effect.flip,
        Effect.provide(llm),
      ),
    );
    expect(err._tag).toBe("StructuredOutputError");
    expect(err.rawText).toBe("garbage");
  });
});

describe("extractObjectFromAnswer — provenance report is kept", () => {
  const contract = toSchemaContract(Schema.Struct({ city: Schema.String }));

  it("success carries objectReport (native layer)", async () => {
    const r = await Effect.runPromise(
      extractObjectFromAnswer({ contract, finalAnswer: "Paris", onParseFail: "degrade" }).pipe(
        Effect.provide(TestLLMServiceLayer([{ json: { city: "Paris" } }])),
      ),
    );
    expect(r.objectReport?.outcome).toBe("success");
    expect(r.objectReport?.layer).toBe("native");
  });

  it("degrade carries the failure report, not just its text", async () => {
    const r = await Effect.runPromise(
      extractObjectFromAnswer({ contract, finalAnswer: "garbage", onParseFail: "degrade" }).pipe(
        Effect.provide(TestLLMServiceLayer([{ text: "garbage" }])),
      ),
    );
    expect(r.objectError).toBeDefined();
    expect(r.objectReport?.outcome).toBe("failure");
    expect(r.objectReport?.layer).toBeNull();
    expect(r.objectReport?.failure?.kind).toBeDefined();
    expect(r.objectReport?.attempts).toBeGreaterThan(0);
  });

  it("throw carries the report on StructuredOutputError", async () => {
    const err = await Effect.runPromise(
      extractObjectFromAnswer({ contract, finalAnswer: "garbage", onParseFail: "throw" }).pipe(
        Effect.flip,
        Effect.provide(TestLLMServiceLayer([{ text: "garbage" }])),
      ),
    );
    expect(err.report?.outcome).toBe("failure");
  });
});

describe("deriveObjectFromAnswer", () => {
  const contract = toSchemaContract(Schema.Struct({ city: Schema.String }));

  it("parse-first: a schema-valid answer needs no extraction call and has no report", async () => {
    // An empty scenario would fail any LLM call; parse-first never makes one.
    const r = await Effect.runPromise(
      deriveObjectFromAnswer({ contract, finalAnswer: '```json\n{"city":"Oslo"}\n```' }).pipe(
        Effect.provide(TestLLMServiceLayer([{ text: "unused" }])),
      ),
    );
    expect(r).toEqual({ object: { city: "Oslo" } });
  });

  it("falls back to extraction and keeps its report", async () => {
    const r = await Effect.runPromise(
      deriveObjectFromAnswer({ contract, finalAnswer: "The city is Rome." }).pipe(
        Effect.provide(TestLLMServiceLayer([{ json: { city: "Rome" } }])),
      ),
    );
    expect(r.object).toEqual({ city: "Rome" });
    expect(r.objectReport?.layer).toBe("native");
  });
});

describe("deriveObjectFromAnswer — provided-but-invalid values never reach extraction", () => {
  const verdictContract = toOutputSchemaContract({
    type: "object",
    properties: { verdict: { enum: ["flake", "infra", "real"] }, why: { type: "string" } },
    required: ["verdict", "why"],
  });
  // If extraction ran, this scenario would hand back a valid, rewritten object.
  const rewriting = TestLLMServiceLayer([{ json: { verdict: "real", why: "rewritten" } }]);

  it("out-of-enum value: objectError names the path, no object, extraction never runs", async () => {
    const r = await Effect.runPromise(
      deriveObjectFromAnswer({ contract: verdictContract, finalAnswer: '{"verdict":"decline","why":"x"}' }).pipe(
        Effect.provide(rewriting),
      ),
    );
    expect(r.object).toBeUndefined();
    expect(r.objectReport).toBeUndefined();
    expect(r.objectError).toContain("object.verdict");
    expect(r.objectError).toContain("must be one of flake|infra|real");
  });

  it("missing field still falls through to extraction", async () => {
    const r = await Effect.runPromise(
      deriveObjectFromAnswer({ contract: verdictContract, finalAnswer: '{"verdict":"real"}' }).pipe(
        Effect.provide(rewriting),
      ),
    );
    expect(r.object).toEqual({ verdict: "real", why: "rewritten" });
  });

  it("prose answer still falls through to extraction", async () => {
    const r = await Effect.runPromise(
      deriveObjectFromAnswer({ contract: verdictContract, finalAnswer: "I decline." }).pipe(Effect.provide(rewriting)),
    );
    expect(r.object).toEqual({ verdict: "real", why: "rewritten" });
  });
});

describe("withObjectFailure", () => {
  const base: {
    objectError?: string;
    success: boolean;
    outcome: AgentOutcome;
    error?: string;
    receipt?: TrustReceipt;
  } = { success: true, outcome: "success", receipt: { verifierVerdict: "pass" } as TrustReceipt };

  it("objectError makes the result failed with a non-passing verdict", () => {
    const r = withObjectFailure({ ...base, objectError: "object.verdict: bad" });
    expect(r.success).toBe(false);
    expect(r.outcome).toBe("failed");
    expect(r.error).toBe("outputSchema validation failed: object.verdict: bad");
    expect(r.receipt?.verifierVerdict).toBe("reject");
  });

  it("a result without objectError is unchanged", () => {
    expect(withObjectFailure(base)).toBe(base);
  });
});
