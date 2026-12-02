// Fork-replay counterfactual (src/fork/): the recorded-prefix / live-suffix LLM
// layer routes and logs calls as documented, and the fork point and divergence
// helpers read real H3 traces correctly.
import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { LLMService, TestLLMServiceLayer, type CompletionRequest } from "@reactive-agents/llm-provider"
import { loadTrace } from "@reactive-agents/trace"
import {
  emptyForkLog,
  forkPointOf,
  liveRequestKey,
  makePrefixReplayLLMLayer,
  recordedCalls,
  type RecordedCall,
} from "../src/fork/prefix-replay-llm.js"
import { activationForkPoint, firstDivergence, FORK_TOGGLES, recordedPins } from "../src/fork/fork-replay.js"
import { GUARD_IDS } from "@reactive-agents/reasoning"

const req = (text: string): CompletionRequest => ({ messages: [{ role: "user", content: text }], systemPrompt: "sys" })
const rec = (text: string, answer: string): RecordedCall => ({ key: liveRequestKey(req(text)), response: { content: answer } })
const FIXTURES = join(import.meta.dir, "../../trace/tests/fixtures")

const complete = (layer: ReturnType<typeof makePrefixReplayLLMLayer>, texts: readonly string[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService
      const out: string[] = []
      for (const t of texts) out.push((yield* llm.complete(req(t))).content)
      return out
    }).pipe(Effect.provide(layer)),
  )

describe("makePrefixReplayLLMLayer", () => {
  const recorded = [rec("a", "recorded-0"), rec("b", "recorded-1"), rec("c", "recorded-2")]
  const live = TestLLMServiceLayer([{ text: "live" }])

  it("replays calls before the fork point and goes live from it", async () => {
    const log = emptyForkLog()
    const out = await complete(makePrefixReplayLLMLayer({ recorded, forkAt: 2, provider: "ollama", model: "m", log, live }), ["a", "b", "c"])
    expect(out).toEqual(["recorded-0", "recorded-1", "live"])
    expect(log.calls.map((c) => c.mode)).toEqual(["replayed", "replayed", "live"])
    expect(log.calls.map((c) => c.matchesRecording)).toEqual([true, true, true])
    expect(log.prefixDivergedAt).toBeNull()
  })

  it("a prefix request that differs from the recording stops replay there and is logged", async () => {
    const log = emptyForkLog()
    const out = await complete(makePrefixReplayLLMLayer({ recorded, forkAt: 3, provider: "ollama", model: "m", log, live }), ["a", "X", "c"])
    expect(out).toEqual(["recorded-0", "live", "live"])
    expect(log.prefixDivergedAt).toBe(1)
    // Once diverged, later calls stay live even when their request matches again.
    expect(log.calls[2]).toEqual({ index: 2, mode: "live", matchesRecording: true })
  })

  // Sweep 2026-12-02: `fork_0` on every call made the kernel pair observations to the
  // wrong actions (call-id pairing), and every cogito:8b h3-todo-heavy replay diverged.
  it("replayed tool-call ids are unique across model calls; the stop reason survives", async () => {
    const withCall = (text: string): RecordedCall => ({
      key: liveRequestKey(req(text)),
      response: { content: "", toolCalls: [{ name: "file-read", arguments: { path: "a" } }], stopReason: "max_tokens" },
    })
    const layer = makePrefixReplayLLMLayer({ recorded: [withCall("a"), withCall("b")], forkAt: 2, provider: "ollama", model: "m", log: emptyForkLog(), live })
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService
        return [yield* llm.complete(req("a")), yield* llm.complete(req("b"))]
      }).pipe(Effect.provide(layer)),
    )
    const ids = out.flatMap((r) => (r.toolCalls ?? []).map((tc) => tc.id))
    expect(new Set(ids).size).toBe(2)
    expect(out.map((r) => r.stopReason)).toEqual(["max_tokens", "max_tokens"])
  })

  // Concurrent plan steps are recorded in completion order (sweep 2026-12-02, h3-plan-only).
  it("prefix calls match by request, not position: a reordered prefix still replays", async () => {
    const log = emptyForkLog()
    const out = await complete(makePrefixReplayLLMLayer({ recorded, forkAt: 2, provider: "ollama", model: "m", log, live }), ["b", "a", "c"])
    expect(out).toEqual(["recorded-1", "recorded-0", "live"])
    expect(log.prefixDivergedAt).toBeNull()
  })

  // qwen3:4b rw-3 run 1 (sweep 2026-12-02): the live seeded planner wrote a different plan.
  it("a prefix completeStructured call replays its recorded JSON through the request schema; a miss goes live", async () => {
    const Plan = Schema.Struct({ steps: Schema.Array(Schema.String) })
    const sreq = (text: string) => ({ ...req(text), outputSchema: Plan })
    const log = emptyForkLog()
    const layer = makePrefixReplayLLMLayer({
      recorded: [],
      forkAt: 0,
      structuredPrefix: [{ key: liveRequestKey(req("plan")), response: { content: JSON.stringify({ steps: ["read", "write"] }) } }],
      provider: "ollama",
      model: "m",
      log,
      live: TestLLMServiceLayer([{ json: { steps: ["live"] } }]),
    })
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService
        return [yield* llm.completeStructured(sreq("plan")), yield* llm.completeStructured(sreq("plan")), yield* llm.completeStructured(sreq("other"))]
      }).pipe(Effect.provide(layer)),
    )
    expect(out).toEqual([{ steps: ["read", "write"] }, { steps: ["live"] }, { steps: ["live"] }])
    expect([log.structuredReplayed, log.structuredLive]).toEqual([1, 2])
  })

  it("forkAt 0 is a fully live rerun; calls past the recording log matchesRecording null", async () => {
    const log = emptyForkLog()
    await complete(makePrefixReplayLLMLayer({ recorded, forkAt: 0, provider: "ollama", model: "m", log, live }), ["a", "b", "c", "d"])
    expect(log.calls.every((c) => c.mode === "live")).toBe(true)
    expect(log.calls[3]!.matchesRecording).toBeNull()
  })
})

describe("fork point and divergence on recorded H3 traces", () => {
  it("counts complete/stream calls before the first activation", async () => {
    const t = await loadTrace(join(FIXTURES, "h3-cogito-todo-heavy-unread-input.jsonl"))
    const calls = recordedCalls(t.events)
    expect(calls.length).toBe(13)
    const at = activationForkPoint(t.events, "guard:dispatcher_early_stop:terminate")
    expect(at).not.toBeNull()
    expect(at!).toBeLessThanOrEqual(calls.length)
    expect(activationForkPoint(t.events, "no-such-mechanism")).toBeNull()
    expect(forkPointOf(t.events, () => true)).toBe(0)
  })

  it("firstDivergence: null for identical sequences, first differing index otherwise, length counts", async () => {
    const t = await loadTrace(join(FIXTURES, "h3-cogito-todo-heavy-unread-input.jsonl"))
    const calls = recordedCalls(t.events)
    expect(firstDivergence(calls, calls)).toBeNull()
    expect(firstDivergence(calls, calls.slice(0, 5))).toBe(5)
    expect(firstDivergence(calls, [calls[0]!, rec("other", "x"), ...calls.slice(2)])).toBe(1)
    expect(firstDivergence(calls, [calls[1]!, calls[0]!, ...calls.slice(2)])).toBeNull()
  })

  it("recordedPins: the prompt's Date line and the stall threshold the run used", async () => {
    const t = await loadTrace(join(FIXTURES, "h3-cogito-todo-heavy-unread-input.jsonl"))
    // Recorded before run-started carried stallThreshold: RI on, no long-horizon profile = 4.
    expect(recordedPins(t.events)).toEqual({ date: "Thursday, November 5, 2026", stallThreshold: 4 })
  })
})

describe("FORK_TOGGLES", () => {
  it("one toggle per guard id, per controller decision, and stall-off", () => {
    for (const id of GUARD_IDS) expect(FORK_TOGGLES[`guard:${id}`]).toBeDefined()
    for (const d of ["earlyStop", "strategySwitch", "toolFailureRedirect"]) expect(FORK_TOGGLES[`controller:${d}`]).toBeDefined()
    expect(FORK_TOGGLES["stall-off"]).toBeDefined()
    expect(FORK_TOGGLES["ri-controller-off"]).toBeUndefined()
  })
})
