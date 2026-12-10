import { describe, it, expect } from "bun:test";
import { Option } from "effect";
import { buildPriceSnapshot } from "../src/price-book/snapshot-generator.js";
import { priceFor } from "../src/price-book/price-book.js";

const row = (provider: string, input: number, output: number, extra: Record<string, unknown> = {}) => ({
  litellm_provider: provider,
  mode: "chat",
  input_cost_per_token: input / 1_000_000,
  output_cost_per_token: output / 1_000_000,
  ...extra,
});

describe("PriceBook snapshot: Bedrock rows", () => {
  const table = {
    "anthropic.claude-sonnet-4-6": row("bedrock_converse", 3, 15, { cache_read_input_token_cost: 0.3 / 1e6 }),
    "us.anthropic.claude-sonnet-4-6": row("bedrock_converse", 3.3, 16.5),
    "anthropic.claude-3-opus-20240229-v1:0": row("bedrock", 15, 75),
    "bedrock/us-east-1/anthropic.claude-v1": row("bedrock", 8, 24),
    "amazon.nova-pro-v1:0": row("bedrock_converse", 0.8, 3.2),
    "meta.llama3-70b-instruct-v1:0": row("bedrock", 2.65, 3.5),
  };
  it("keeps bedrock and bedrock_converse Claude rows under the bedrock provider", () => {
    const { rows } = buildPriceSnapshot(table, "2026-12-10");
    expect(rows["bedrock:anthropic.claude-sonnet-4-6"]).toMatchObject({ input: 3, output: 15, cacheRead: 0.3 });
    expect(rows["bedrock:us.anthropic.claude-sonnet-4-6"]).toMatchObject({ input: 3.3, output: 16.5 });
    expect(rows["bedrock:anthropic.claude-3-opus-20240229-v1:0"]).toMatchObject({ input: 15, output: 75 });
  });

  it("drops region-keyed (slash) rows and non-Anthropic Bedrock models", () => {
    const ids = Object.keys(buildPriceSnapshot(table, "2026-12-10").rows).filter((k) => k.startsWith("bedrock:"));
    expect(ids.some((k) => k.includes("/"))).toBe(false);
    expect(ids.some((k) => k.includes("nova") || k.includes("llama"))).toBe(false);
  });
});

describe("PriceBook lookup: Bedrock ids", () => {
  it("prices a Bedrock model id exactly (the region prefix is part of the price key)", () => {
    const base = priceFor("bedrock", "anthropic.claude-sonnet-4-6");
    const us = priceFor("bedrock", "us.anthropic.claude-sonnet-4-6");
    expect(Option.isSome(base) && Option.isSome(us)).toBe(true);
    if (Option.isSome(base) && Option.isSome(us)) {
      // Regional profiles bill above the base id; stripping the prefix would underbill.
      expect(us.value.input).toBeGreaterThan(base.value.input);
    }
  });

  it("does not price an unknown Bedrock id (unknown, never free)", () => {
    expect(Option.isNone(priceFor("bedrock", "us.anthropic.claude-not-a-model-v9:0"))).toBe(true);
  });
});
