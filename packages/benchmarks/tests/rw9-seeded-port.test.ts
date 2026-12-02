// Run: bun run repo test packages/benchmarks/tests/rw9-seeded-port.test.ts
//
// rw-9's task text embeds its price server's URL. With a random port, two
// seeded arms sent different task text and the pair never matched
// (2026-12-02-decisive-measurement M1). Under a seed the port is now a function
// of the seed. Zero tokens: a real bench cell with a request-recording scripted
// model (`.withReplayLLM` through the build seam).
import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { messageContentToString } from "@reactive-agents/llm-provider"
import { dispatch, rw9PortFor, RW9_SEEDED_PORT_BASE, RW9_SEEDED_PORT_SPAN, writeFixtures } from "../src/run-internal.js"
import { withRunSeed } from "../src/seed.js"
import { policyLLMLayer } from "../src/sim/policy-model.js"
import { H3_TASKS } from "../src/h3/tasks.js"
import { H3_VARIANT } from "../src/h3/run-h3.js"
import type { ModelVariant } from "../src/types.js"

const WORK = join(process.cwd(), `.bench-run-${process.pid}-rw9-port`)
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

const SCRIPTED: ModelVariant = { id: "scripted", provider: "test", model: "test", contextTier: "local" }
const rw9 = H3_TASKS.find((t) => t.id === "rw-9")!

/** The URL the run's first model request names. */
async function urlSent(seed: number | undefined): Promise<string> {
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(WORK, { recursive: true })
  writeFixtures(rw9, WORK)
  const rec = policyLLMLayer(() => ({ text: "Prices unavailable." }), 1)
  await withRunSeed(seed, () =>
    dispatch(rw9, SCRIPTED, H3_VARIANT, WORK, 20_000, undefined, { configure: (b) => void b.withReplayLLM(rec.layer) }),
  )
  const first = rec.calls.find((c) => c.channel === "agent")
  const text = first ? first.req.messages.map((m) => messageContentToString(m.content)).join("\n") : ""
  return /http:\/\/localhost:\d+/.exec(text)?.[0] ?? ""
}

describe("rw-9 seeded port", () => {
  it("rw9PortFor: unseeded = any free port; seeded = base + seed mod span", () => {
    expect(rw9PortFor(undefined)).toBe(0)
    expect(rw9PortFor(8000)).toBe(RW9_SEEDED_PORT_BASE + 8000)
    expect(rw9PortFor(8000 + RW9_SEEDED_PORT_SPAN)).toBe(RW9_SEEDED_PORT_BASE + 8000)
    expect(rw9PortFor(2_147_483_647)).toBeLessThan(RW9_SEEDED_PORT_BASE + RW9_SEEDED_PORT_SPAN)
  })

  it("two runs on one seed send the same task text; another seed sends another port", async () => {
    const a = await urlSent(8001)
    const b = await urlSent(8001)
    expect(a).toBe(`http://localhost:${rw9PortFor(8001)}`)
    expect(b).toBe(a)
    expect(await urlSent(8002)).toBe(`http://localhost:${rw9PortFor(8002)}`)
  }, 60_000)
})
