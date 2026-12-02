// Seam pin: healing/json-array-arg.ts, the one reader for a JSON array sent
// as a string to an `array` parameter (healing coercion + input validator).
// Direct import so a behavior change here lands with this pin.
import { describe, it, expect } from "bun:test"
import { describeJsonParseFailure, jsonArrayArgMessage, readJsonArrayArg } from "../../src/healing/json-array-arg.js"
import { repairJsonLenient } from "../../src/healing/json-repair.js"

describe("describeJsonParseFailure", () => {
  it("returns undefined for valid JSON", () => {
    expect(describeJsonParseFailure('[{"a": [1, "x\\n", true, null]}]')).toBeUndefined()
  })

  it("names the first failure position and reason", () => {
    expect(describeJsonParseFailure('[{"a": 1}}, "b": 2}]')).toEqual({
      at: 9,
      reason: 'expected "," or "]" after an array item',
    })
    expect(describeJsonParseFailure('[{"a": 1}]}')).toEqual({ at: 10, reason: "unexpected text after the end of the array" })
    expect(describeJsonParseFailure('[{"a": 1')).toEqual({
      at: 8,
      reason: "unexpected end of text (an unclosed string, object or array)",
    })
    expect(describeJsonParseFailure('["a" "b"]')).toEqual({ at: 5, reason: 'expected "," or "]" after an array item' })
    expect(describeJsonParseFailure('[{a: 1}]')).toEqual({ at: 2, reason: "expected a quoted key" })
  })
})

describe("readJsonArrayArg", () => {
  it("parses a valid array with no repair", () => {
    expect(readJsonArrayArg(' [{"content": "a, b"}] ', "object")).toEqual({
      ok: true,
      value: [{ content: "a, b" }],
      repaired: false,
    })
  })

  it("repairs swapped closers when items are objects", () => {
    expect(readJsonArrayArg('[{"content": "x", "icon": "y"]}', "object")).toEqual({
      ok: true,
      value: [{ content: "x", icon: "y" }],
      repaired: true,
    })
  })

  it("refuses a truncation repair and reports the original failure", () => {
    expect(readJsonArrayArg('[{"content": "x"}', "object")).toEqual({
      ok: false,
      at: 17,
      reason: "unexpected end of text (an unclosed string, object or array)",
    })
  })

  it("refuses a repair whose items fail the declared object item type", () => {
    const r = readJsonArrayArg('["x"}', "object")
    expect(r.ok).toBe(false)
    // Without an item type the same swap is accepted.
    expect(readJsonArrayArg('["x"}')).toEqual({ ok: true, value: ["x"], repaired: true })
  })

  it("never wraps a surplus closer as a one-item array", () => {
    const r = readJsonArrayArg('[{"content": "x", "properties": {}}}, "creation_mode": "draft"}]', "object")
    expect(r).toEqual({ ok: false, at: 35, reason: 'expected "," or "]" after an array item' })
  })

  it("message carries position, reason, excerpt and the fix", () => {
    const text = '[{"content": "x"}}, "mode": "draft"}]'
    const r = readJsonArrayArg(text, "object")
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(jsonArrayArgMessage("pages", text, r)).toBe(
      'Parameter "pages": your JSON array does not parse (at char 17: expected "," or "]" after an array item, near ' +
        JSON.stringify('[{"content": "x"}}, "mode": "draft"}]') +
        "). Send the array itself, not a string.",
    )
  })
})

describe("repairJsonLenient swapMismatchedClosers", () => {
  it("is off by default (existing callers unchanged)", () => {
    expect(repairJsonLenient('[{"a": 1]}').ok).toBe(false)
  })

  it("swaps a mismatched closer and records the edit", () => {
    const r = repairJsonLenient('[{"a": 1]}', { swapMismatchedClosers: true })
    expect(r).toEqual({
      ok: true,
      value: [{ a: 1 }],
      text: '[{"a": 1}]',
      edits: [
        { kind: "swap-closer", at: 8 },
        { kind: "swap-closer", at: 9 },
      ],
    })
  })

  it("still refuses a surplus closer with nothing open", () => {
    expect(repairJsonLenient('[{"a": 1}]}', { swapMismatchedClosers: true }).ok).toBe(false)
  })
})
