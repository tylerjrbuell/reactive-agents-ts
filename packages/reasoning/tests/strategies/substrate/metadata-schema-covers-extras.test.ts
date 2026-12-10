import { describe, it, expect } from "bun:test";
import { ReasoningMetadataSchema, type ReasoningMetadata } from "../../../src/types/reasoning.js";
import { RESERVED_RELAY_KEYS } from "../../../src/strategies/substrate/strategy-run.js";

/**
 * Keys the substrate emits into result metadata that are not reserved relay
 * keys: strategy extras and kernel-terminal relays (`kernelTerminalMetadata`,
 * `outcomeRelay` markers, the engine's fallback result).
 */
const EMITTED_BEYOND_RESERVED = [
  "awaitingApprovalFor",
  "awaitingInteractionFor",
  "scratchpad",
  "lastDialectObserved",
  "strategyFallback",
  "planOnly",
] as const satisfies readonly (keyof ReasoningMetadata)[];

/** Reserved relay keys the schema deliberately omits (consumed by the terminal mint, never on the result). */
const NOT_ON_RESULT: readonly string[] = ["statusCap"];

const schemaKeys = new Set(Object.keys(ReasoningMetadataSchema.fields));

describe("ReasoningMetadataSchema covers the substrate's emitted keys", () => {
  it("declares every reserved relay key", () => {
    const missing = RESERVED_RELAY_KEYS.filter((k) => !NOT_ON_RESULT.includes(k) && !schemaKeys.has(k));
    expect(missing).toEqual([]);
  });

  it("declares every other emitted key", () => {
    expect(EMITTED_BEYOND_RESERVED.filter((k) => !schemaKeys.has(k))).toEqual([]);
  });
});
