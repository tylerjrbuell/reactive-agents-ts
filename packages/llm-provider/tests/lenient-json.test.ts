import { describe, it, expect } from "bun:test";
import { parseJsonLenient } from "../src/lenient-json.js";

describe("parseJsonLenient", () => {
  it("parses valid JSON unchanged", () => {
    expect(parseJsonLenient('{"a":[1,2],"b":"x"}')).toEqual({ a: [1, 2], b: "x" });
  });

  it("strips a ```json fence", () => {
    expect(parseJsonLenient('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("strips a bare ``` fence", () => {
    expect(parseJsonLenient('```\n[1,2]\n```')).toEqual([1, 2]);
  });

  it("slices the outermost object out of surrounding prose", () => {
    expect(parseJsonLenient('Here you go: {"a":{"b":1}} hope it helps')).toEqual({ a: { b: 1 } });
  });

  it("removes trailing commas in objects and arrays", () => {
    expect(parseJsonLenient('{"a":[1,2,],"b":{"c":1,},}')).toEqual({ a: [1, 2], b: { c: 1 } });
  });

  it("never touches commas inside string literals", () => {
    expect(parseJsonLenient('{"a":"x,}","b":"y,]",}')).toEqual({ a: "x,}", b: "y,]" });
    expect(parseJsonLenient('{"a":"q\\",}",}')).toEqual({ a: 'q",}' });
  });

  it("handles fence plus trailing comma together", () => {
    expect(parseJsonLenient('```json\n{"a":1,}\n```')).toEqual({ a: 1 });
  });

  it("throws on unrecoverable input", () => {
    expect(() => parseJsonLenient("not json at all")).toThrow();
    expect(() => parseJsonLenient('{"a":')).toThrow();
  });
});
