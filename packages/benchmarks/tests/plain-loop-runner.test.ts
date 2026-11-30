import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { COMPETITOR_RUNNERS } from "../src/competitors/index.js"
import { runPlainTool } from "../src/competitors/ollama-plain-loop.js"
import { resolveBenchPrompt } from "../src/run-internal.js"
import { H3_TASKS } from "../src/h3/tasks.js"
import type { BenchmarkTask } from "../src/types.js"

describe("plain-loop baseline runner", () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "plain-loop-")) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  test("is registered as a competitor runner", () => {
    expect(COMPETITOR_RUNNERS["plain-loop"]?.framework).toBe("plain-loop")
  })

  test("reads relative and in-root absolute paths, refuses escapes", () => {
    writeFileSync(join(root, "a.json"), "{\"count\":1}")
    expect(runPlainTool(root, "file-read", { path: "a.json" })).toBe("{\"count\":1}")
    expect(runPlainTool(root, "file-read", { path: join(root, "a.json") })).toBe("{\"count\":1}")
    expect(runPlainTool(root, "file-read", { path: "../etc/passwd" })).toStartWith("Error:")
    expect(runPlainTool(root, "file-read", { path: "missing.txt" })).toStartWith("Error:")
  })

  test("writes strings verbatim and JSON values as 2-space JSON", () => {
    runPlainTool(root, "file-write", { path: "out/x.txt", content: "34" })
    expect(readFileSync(join(root, "out/x.txt"), "utf8")).toBe("34")
    runPlainTool(root, "file-write", { path: "t.json", content: { totalUnits: 3 } })
    expect(readFileSync(join(root, "t.json"), "utf8")).toBe("{\n  \"totalUnits\": 3\n}")
    expect(runPlainTool(root, "nope", {})).toStartWith("Error:")
  })

  test("resolveBenchPrompt rewrites fixture paths and adds the working-directory header", () => {
    const src = H3_TASKS.find((t) => t.id === "h3-exact-value")!
    const task: BenchmarkTask = { ...src, prompt: "Read a.json now.", fixtures: [{ path: "a.json", content: "{}" }] }
    expect(resolveBenchPrompt(task, "/w")).toBe("Working directory for this task: /w\n\nRead /w/a.json now.")
    expect(resolveBenchPrompt({ ...task, prompt: "Hi", fixtures: [] }, "/w")).toBe("Hi")
  })
})
