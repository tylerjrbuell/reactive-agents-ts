import { describe, it, expect } from "bun:test";
import { Schema } from "effect";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { toSchemaContract } from "./schema-contract.js";

describe("toSchemaContract — Effect Schema", () => {
  const S = Schema.Struct({ total: Schema.Number, currency: Schema.String });
  it("validates a conforming value", () => {
    const c = toSchemaContract(S);
    const r = c.validate({ total: 42, currency: "USD" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.total).toBe(42);
  });
  it("rejects a non-conforming value with issues", () => {
    const c = toSchemaContract(S);
    const r = c.validate({ total: "nope" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues.length).toBeGreaterThan(0);
      expect(r.issues[0].message.length).toBeGreaterThan(0);
    }
  });
  it("derives a JSON schema for native enforcement", () => {
    const c = toSchemaContract(S);
    const js = c.toJsonSchema();
    expect(js).toBeDefined();
    expect((js as Record<string, unknown>).type).toBe("object");
  });
  it("exposes the underlying effect schema", () => {
    const c = toSchemaContract(S);
    expect(c.effectSchema).toBe(S);
  });
});

describe("toSchemaContract — Standard Schema", () => {
  const std: StandardSchemaV1<unknown, { total: number }> = {
    "~standard": { version: 1, vendor: "test",
      validate: (value) => (typeof value === "object" && value !== null && typeof (value as { total?: unknown }).total === "number")
        ? { value: value as { total: number } }
        : { issues: [{ message: "total must be a number", path: ["total"] }] } },
  };
  it("validates via ~standard.validate", () => { const c = toSchemaContract(std); const r = c.validate({ total: 7 }); expect(r.ok).toBe(true); if (r.ok) expect(r.value.total).toBe(7); });
  it("reports issues from ~standard.validate", () => {
    const c = toSchemaContract(std);
    const r = c.validate({ total: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues.length).toBeGreaterThan(0);
      expect(r.issues[0].message).toContain("total");
      expect(r.issues[0].path).toEqual(["total"]);
    }
  });
  it("returns undefined JSON schema when the validator has no emitter", () => { expect(toSchemaContract(std).toJsonSchema()).toBeUndefined(); });
  it("uses ~standard.jsonSchema.output when present (StandardJSONSchemaV1 extension)", () => {
    const stdWithJsonSchema: StandardSchemaV1<unknown, { total: number }> & {
      "~standard": StandardSchemaV1.Props<unknown, { total: number }> & {
        jsonSchema: { output: (opts: { target: string }) => Record<string, unknown> };
      };
    } = {
      "~standard": {
        ...std["~standard"],
        jsonSchema: {
          output: (_opts) => ({ type: "object", properties: { total: { type: "number" } } }),
        },
      },
    };
    const js = toSchemaContract(stdWithJsonSchema).toJsonSchema();
    expect(js).toBeDefined();
    expect((js as Record<string, unknown>).type).toBe("object");
  });
  it("surfaces an issue when ~standard.validate is async", () => {
    const asyncStd: StandardSchemaV1<unknown, unknown> = {
      "~standard": { version: 1, vendor: "test", validate: async (v) => ({ value: v }) },
    };
    const r = toSchemaContract(asyncStd).validate({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0].message).toContain("async");
  });
});

import { z } from "zod";
describe("toSchemaContract — Zod JSON Schema (zod-to-json-schema)", () => {
  it("renders a JSON schema for a Zod schema (was undefined → blind prompt)", () => {
    const Invoice = z.object({ vendor: z.string(), total: z.number(), lineItems: z.array(z.object({ amount: z.number() })) });
    const c = toSchemaContract(Invoice as never);
    const js = c.toJsonSchema();
    expect(js).toBeDefined();
    const s = JSON.stringify(js);
    expect(s).toContain("vendor");
    expect(s).toContain("total");
    expect(s).toContain("lineItems");
  });
});

import { z as z4 } from "zod/v4";
describe("toSchemaContract — Zod 4 JSON Schema (native toJSONSchema)", () => {
  it("renders a JSON schema for a Zod 4 schema", () => {
    const Invoice = z4.object({ vendor: z4.string(), total: z4.number() });
    const js = toSchemaContract(Invoice as never).toJsonSchema();
    expect(js).toBeDefined();
    const s = JSON.stringify(js);
    expect(s).toContain("vendor");
    expect(s).toContain("total");
  });
});

import * as vb from "valibot";
import { type as arkType } from "arktype";
describe("toSchemaContract — Valibot + ArkType JSON Schema", () => {
  it("renders JSON schema for a Valibot schema (was undefined → blind)", () => {
    const s = vb.array(vb.object({ name: vb.string(), price: vb.number() }));
    const c = toSchemaContract(s as never);
    const js = JSON.stringify(c.toJsonSchema());
    expect(c.toJsonSchema()).toBeDefined();
    expect(js).toContain("name");
    expect(js).toContain("price");
    expect(c.validate([{ name: "x", price: 1 }]).ok).toBe(true);
  });
  it("renders JSON schema for an ArkType schema (native .toJsonSchema)", () => {
    const s = arkType({ name: "string", price: "number" }).array();
    const c = toSchemaContract(s as never);
    const js = JSON.stringify(c.toJsonSchema());
    expect(c.toJsonSchema()).toBeDefined();
    expect(js).toContain("name");
    expect(js).toContain("price");
    expect(c.validate([{ name: "x", price: 1 }]).ok).toBe(true);
  });
});
