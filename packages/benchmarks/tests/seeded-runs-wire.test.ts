// Run: bun test packages/benchmarks/tests/seeded-runs-wire.test.ts --timeout 15000
//
// Seeded paired runs reach the wire (src/seed.ts). Zero-token: the `ollama` SDK
// is mocked, so the REAL runtime build + kernel run of an internal bench arm
// sends its requests here. Pins that the run-scoped LLM_DEFAULT_SEED is read
// when the run's LLM layer is built (inside `withRunSeed`), so every request of
// the run carries `options.seed`; and that an unseeded run sends no seed key.
import { afterAll, describe, expect, it, mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Bun module mocks are process-global and leak across test files: capture the
// real module and re-install it in afterAll.
const realOllamaModule = { ...(await import("ollama")) }
afterAll(() => {
  mock.module("ollama", () => realOllamaModule)
})

type ChatOpts = { readonly stream?: boolean; readonly options?: Record<string, unknown> }
const sent: Array<Record<string, unknown> | undefined> = []

const finalMessage = {
  model: "qwen3:4b",
  message: { role: "assistant", content: "hi", tool_calls: undefined },
  done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 2,
}

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = async (opts: ChatOpts) => {
      sent.push(opts.options)
      if (!opts.stream) return finalMessage
      return {
        abort: () => {},
        [Symbol.asyncIterator]: async function* () {
          yield { message: { role: "assistant", content: "hi" }, done: false }
          yield { ...finalMessage, message: { role: "assistant", content: "" } }
        },
      }
    }
    embed = async () => ({ embeddings: [[0.1]] })
    show = async () => ({ template: "default", capabilities: ["completion", "tools"], model_info: {} })
    ps = async () => ({ models: [] })
  },
}))

const { dispatch } = await import("../src/run-internal.js")
const { withRunSeed } = await import("../src/seed.js")

async function runOnce(seed: number | undefined): Promise<Array<Record<string, unknown> | undefined>> {
  sent.length = 0
  const dir = mkdtempSync(join(tmpdir(), "seed-wire-"))
  try {
    await withRunSeed(seed, () => dispatch(
      { id: "seed-wire", tier: "trivial", name: "seed wire", prompt: "Say hi.", successCriteria: { type: "regex", pattern: "hi" } },
      { id: "qwen3:4b", provider: "ollama", model: "qwen3:4b", contextTier: "local" },
      { type: "internal", id: "ra-plain", label: "RA plain", config: {} },
      dir, 10_000,
    ))
    return [...sent]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("seeded run reaches the Ollama wire", () => {
  it("every request of a seeded run carries options.seed; an unseeded run carries none", async () => {
    const seeded = await runOnce(123)
    expect(seeded.length).toBeGreaterThan(0)
    for (const o of seeded) expect(o?.seed).toBe(123)
    const unseeded = await runOnce(undefined)
    expect(unseeded.length).toBeGreaterThan(0)
    for (const o of unseeded) expect(o !== undefined && "seed" in o).toBe(false)
  }, 30_000)
})
