import { describe, it, expect } from "bun:test"
import { foldStrayKeysIntoObjectParam } from "../../src/healing/param-structure-healer.js"
import { runHealingPipeline } from "../../src/healing/healing-pipeline.js"

const opTool = {
  name: "ops-tool",
  description: "Run an op",
  parameters: [
    { name: "op", type: "string", required: true },
    { name: "input", type: "object", required: false },
  ],
}

describe("foldStrayKeysIntoObjectParam", () => {
  it("folds flat keys into the sole optional object param", () => {
    const r = foldStrayKeysIntoObjectParam({ op: "autonomic.get", botId: "alpha" }, opTool)
    expect(r.healed).toEqual({ op: "autonomic.get", input: { botId: "alpha" } })
    expect(r.actions).toEqual([{ stage: "param-structure", from: "botId", to: "input" }])
  })

  it("merges into an existing object param without overriding it", () => {
    const r = foldStrayKeysIntoObjectParam({ op: "x", a: 1, input: { b: 2 } }, opTool)
    expect(r.healed).toEqual({ op: "x", input: { b: 2, a: 1 } })
  })

  it("leaves the call untouched when a stray key also exists in the object", () => {
    const args = { op: "x", botId: "flat", input: { botId: "nested" } }
    const r = foldStrayKeysIntoObjectParam(args, opTool)
    expect(r.healed).toEqual(args)
    expect(r.actions).toEqual([])
  })

  it("leaves the call untouched when the object param holds a non-object", () => {
    const args = { op: "x", botId: "a", input: "str" }
    expect(foldStrayKeysIntoObjectParam(args, opTool).healed).toEqual(args)
  })

  it("is a no-op when the tool has no object param", () => {
    const schema = { ...opTool, parameters: [{ name: "op", type: "string", required: true }] }
    const r = foldStrayKeysIntoObjectParam({ op: "x", extra: 1 }, schema)
    expect(r.healed).toEqual({ op: "x", extra: 1 })
    expect(r.actions).toEqual([])
  })

  it("is a no-op when two object params make the target ambiguous", () => {
    const schema = {
      ...opTool,
      parameters: [...opTool.parameters, { name: "options", type: "object", required: false }],
    }
    const args = { op: "x", extra: 1 }
    expect(foldStrayKeysIntoObjectParam(args, schema).healed).toEqual(args)
  })

  it("never moves declared top-level keys", () => {
    const r = foldStrayKeysIntoObjectParam({ op: "x", botId: "a" }, opTool)
    expect((r.healed as { op: string }).op).toBe("x")
  })

  it("folds into a required object param that is missing", () => {
    const schema = {
      ...opTool,
      parameters: [{ name: "input", type: "object", required: true }],
    }
    const r = foldStrayKeysIntoObjectParam({ a: 1 }, schema)
    expect(r.healed).toEqual({ input: { a: 1 } })
  })

  it("preserves nested and primitive values by reference", () => {
    const nested = { deep: [1, { x: true }] }
    const r = foldStrayKeysIntoObjectParam({ op: "x", n: 3, flag: false, obj: nested }, opTool)
    const input = (r.healed as { input: Record<string, unknown> }).input
    expect(input).toEqual({ n: 3, flag: false, obj: nested })
    expect(input.obj).toBe(nested)
  })

  it("is a no-op with no extra keys", () => {
    const args = { op: "x", input: { a: 1 } }
    const r = foldStrayKeysIntoObjectParam(args, opTool)
    expect(r.healed).toEqual(args)
    expect(r.actions).toEqual([])
  })
})

describe("runHealingPipeline — stray-key fold stage", () => {
  const run = (args: Record<string, unknown>) =>
    runHealingPipeline(
      { id: "c1", name: "ops-tool", arguments: args },
      [opTool],
      new Set(),
      "/tmp",
      {},
      {},
    )

  it("folds flat keys before validation would drop them", () => {
    const r = run({ op: "autonomic.get", botId: "alpha" })
    expect(r.succeeded).toBe(true)
    expect(r.call.arguments).toEqual({ op: "autonomic.get", input: { botId: "alpha" } })
    expect(r.actions.some((a) => a.stage === "param-structure" && a.to === "input")).toBe(true)
  })
})
