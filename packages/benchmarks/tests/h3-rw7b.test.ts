// Run: bun run repo test packages/benchmarks/tests/h3-rw7b.test.ts
//
// rw-7b (h3/tasks.ts rw7b()): rw-7's prompt demands `bun test`, so its tool
// surface must be able to run it. Zero tokens: a REAL bench cell with a
// scripted model (`.withReplayLLM` through the build seam) plays the oracle:
// read the three files, write a test, run `bun test` through the offered shell
// (it fails on two bugs, and the model sees the report), fix the files, answer.
// The hidden reference grader then scores the workspace.
import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { TestTurn } from "@reactive-agents/llm-provider"
import { loadTrace } from "@reactive-agents/trace"
import { dispatch, writeFixtures } from "../src/run-internal.js"
import { scoreTask } from "../src/judge.js"
import { policyLLMLayer, type PolicyModel } from "../src/sim/policy-model.js"
import { H3_LEGACY_TASKS, H3_TASKS } from "../src/h3/tasks.js"
import { H3_VARIANT } from "../src/h3/run-h3.js"
import type { ModelVariant } from "../src/types.js"
import { FIXED_PIPELINE, FIXED_PROCESSOR, FIXED_VALIDATOR } from "./fixtures/rw7-reference.js"

const WORK = join(process.cwd(), `.bench-run-${process.pid}-rw7b`)
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

const rw7b = H3_TASKS.find((t) => t.id === "rw-7b")!
const rw7 = H3_LEGACY_TASKS.find((t) => t.id === "rw-7")!
const SCRIPTED: ModelVariant = { id: "scripted", provider: "test", model: "test", contextTier: "local" }

const AGENT_TEST = `import { expect, it } from "bun:test"
import { validate } from "./src/validator.ts"
import { filterLargeList } from "./src/processor.ts"
import { runPipeline } from "./src/pipeline.ts"
it("falsy but present fields are valid", () => expect(validate({ a: 0 }, { required: ["a"] }).valid).toBe(true))
it("filters at exactly 10 items", () => expect(filterLargeList([1,2,3,4,5,6,7,8,9,10], (n) => n > 5).length).toBe(5))
it("pipeline steps run in order", async () => expect(await runPipeline({ count: 0, results: [] })).toEqual(["first-1", "second-1"]))
`

describe("rw-7b definition", () => {
  it("is rw-7 with code-execute swapped for shell-execute; prompt, fixtures and grader unchanged", () => {
    const { id: _a, name: _b, tools: t7b, ...rest7b } = rw7b
    const { id: _c, name: _d, tools: t7, ...rest7 } = rw7
    expect(rest7b).toEqual(rest7)
    expect(t7).toContainEqual({ kind: "available", name: "code-execute" })
    expect(t7b).toEqual([
      { kind: "required", name: "file-read" },
      { kind: "required", name: "file-write" },
      { kind: "available", name: "shell-execute" },
    ])
    expect(rw7b.prompt).toContain("`bun test` exits 0")
  })
})

describe("rw-7b oracle run through the real bench cell", () => {
  it("offers shell-execute (not code-execute), `bun test` runs in the work dir, the fixed workspace grades 1.0", async () => {
    rmSync(WORK, { recursive: true, force: true })
    mkdirSync(WORK, { recursive: true })
    writeFixtures(rw7b, WORK)
    const traceDir = join(WORK, ".trace")
    mkdirSync(traceDir, { recursive: true })
    const p = (f: string): string => join(WORK, f)
    const steps: readonly TestTurn[] = [
      { toolCall: { name: "file-read", args: { path: p("src/validator.ts") }, id: "s0" } },
      { toolCall: { name: "file-read", args: { path: p("src/processor.ts") }, id: "s1" } },
      { toolCall: { name: "file-read", args: { path: p("src/pipeline.ts") }, id: "s2" } },
      { toolCall: { name: "file-write", args: { path: p("agent.test.ts"), content: AGENT_TEST }, id: "s3" } },
      { toolCall: { name: "shell-execute", args: { command: "bun test" }, id: "s4" } },
      { toolCall: { name: "file-write", args: { path: p("src/validator.ts"), content: FIXED_VALIDATOR }, id: "s5" } },
      { toolCall: { name: "file-write", args: { path: p("src/processor.ts"), content: FIXED_PROCESSOR }, id: "s6" } },
      { toolCall: { name: "file-write", args: { path: p("src/pipeline.ts"), content: FIXED_PIPELINE }, id: "s7" } },
      // No second `bun test` call: the runtime's ToolResultCache replays the first
      // (failing) result for an identical shell-execute call made after the fixes
      // (open defect, reported 2026-12-02 h3-instrument; owner: packages/tools).
      { text: "Fixed the validator (falsy values), the off-by-one (>= 10) and the pipeline race." },
    ]
    const oracle: PolicyModel = (_req, ctx) => steps[Math.min(ctx.agentTurn, steps.length - 1)]!
    const rec = policyLLMLayer(oracle, 1)
    const r = await dispatch(rw7b, SCRIPTED, H3_VARIANT, WORK, 60_000, traceDir, { configure: (b) => void b.withReplayLLM(rec.layer) })
    expect(r.status).toBe("pass")

    const firstTools = (rec.agentCalls()[0]?.req.tools ?? []).map((t) => t.name)
    expect(firstTools).toContain("shell-execute")
    expect(firstTools).not.toContain("code-execute")

    const file = readdirSync(traceDir).find((f) => f.endsWith(".jsonl"))!
    const trace = await loadTrace(join(traceDir, file))
    // `bun test` ran in the work dir: it found the agent's test file and reported the
    // two bugs that test covers, and the model saw that report.
    const shell = trace.events.find((e) => e.kind === "tool-call-end" && e.toolName === "shell-execute")
    expect(shell?.kind === "tool-call-end" && shell.ok).toBe(true)
    const shellOut = shell?.kind === "tool-call-end" ? String(shell.result) : ""
    expect(shellOut).toContain("agent.test.ts")
    expect(shellOut).toContain("1 pass")
    expect(shellOut).toContain("2 fail")
    const seenByModel = rec.agentCalls().at(-1)?.req.messages.some((m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("2 fail"))
    expect(seenByModel).toBe(true)

    // After the fixes, `bun test` in the work dir exits 0 (what the prompt demands)...
    const after = spawnSync("bun", ["test"], { cwd: WORK, encoding: "utf8" })
    expect(after.status).toBe(0)
    // ...and the hidden reference grader scores the workspace 1.0.
    const dims = await scoreTask(r.output, rw7b, WORK, 0, 0, { judgeUrl: "http://127.0.0.1:1" })
    expect(dims.find((d) => d.dimension === "accuracy")?.score).toBe(1)
  }, 90_000)
})
