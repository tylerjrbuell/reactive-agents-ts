// Run: bun test packages/reasoning/tests/kernel/discovered-tools-run-scope.test.ts --timeout 20000
//
// The discover-tools set belongs to the run scope (tools `runToolStoresSlot`:
// fresh per root run, reset for sub-agents). Every strategy entry calls
// `resolveExecutableToolCapabilities`; inside a run scope it must NOT empty
// the set, or a tool discovered earlier in the run vanishes on a hook
// follow-up pass, a reflexion sub-pass or a strategy re-entry (the model has
// to rediscover it), and a set the runtime seeds at run start never reaches
// the first think. Outside any run scope the resolver still resets the set,
// so the slot's shared process fallback cannot leak between un-scoped runs.
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Ref, Stream } from "effect"
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider"
import { rootContext } from "@reactive-agents/core"
import { childRunScope, withRunScope } from "@reactive-agents/core/internal/run-scope"
import { currentDiscoveredToolsStore } from "@reactive-agents/tools"
import { resolveExecutableToolCapabilities } from "../../src/kernel/capabilities/act/tool-capabilities.js"
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js"
import { fromDisclosureMode } from "../../src/harness-config.js"
import { executeReactive } from "../../src/strategies/reactive.js"
import { defaultReasoningConfig } from "../../src/types/config.js"
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js"
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js"

const schema = (name: string, description = `${name} tool`): ToolSchema => ({ name, description, parameters: [] })

const A = schema("weather-lookup", "Look up the current weather forecast for a city")
const B = schema("calendar-events", "List calendar events")
const C = schema("email-send", "Send an email")

const seed = (names: readonly string[]) =>
  Effect.flatMap(currentDiscoveredToolsStore, (ref) => Ref.set(ref, new Set(names)))
const readDiscovered = Effect.flatMap(currentDiscoveredToolsStore, (ref) => Ref.get(ref))

/** One resolver entry with a ToolService present (the reset lives in that branch). */
const resolveOnce = resolveExecutableToolCapabilities({ availableToolSchemas: [A] }).pipe(
  Effect.provide(mockToolServiceLayer({})),
)

describe("resolveExecutableToolCapabilities keeps the run's discovered set", () => {
  test("inside a run scope, a seeded set survives repeated entries", async () => {
    const discovered = await Effect.runPromise(
      Effect.gen(function* () {
        yield* seed(["calendar-events"])
        yield* resolveOnce
        yield* resolveOnce
        return yield* readDiscovered
      }).pipe(withRunScope(rootContext("discovered-keep", "agent"))),
    )
    expect([...discovered]).toEqual(["calendar-events"])
  })

  test("outside any run scope, the shared fallback set is still reset", async () => {
    const discovered = await Effect.runPromise(
      Effect.gen(function* () {
        yield* seed(["calendar-events"])
        yield* resolveOnce
        return yield* readDiscovered
      }),
    )
    expect(discovered.size).toBe(0)
  })

  test("a sub-agent scope starts with an empty set even when the parent has discoveries", async () => {
    const { parent, child } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* seed(["calendar-events"])
        const child = yield* Effect.gen(function* () {
          const atStart = new Set(yield* readDiscovered)
          yield* resolveOnce
          return atStart
        }).pipe(childRunScope(rootContext("discovered-child", "sub-agent")))
        const parent = yield* readDiscovered
        return { parent, child }
      }).pipe(withRunScope(rootContext("discovered-parent", "agent"))),
    )
    expect(child.size).toBe(0)
    expect([...parent]).toEqual(["calendar-events"])
  })
})

// ─── The real runner: strategy entry twice in one run scope ─────────────────

/** One explicit-discover reactive run; records the tool names on each LLM call. */
const runStrict = (turns: TestTurn[]) => {
  const inner = TestLLMService(turns)
  const wires: string[][] = []
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        wires.push((request.tools ?? []).map((t) => t.name))
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>
      },
    }),
  )
  // discover-tools surfaces calendar-events, as the real handler would.
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.gen(function* () {
        if (req.toolName === "discover-tools") {
          const ref = yield* currentDiscoveredToolsStore
          yield* Ref.update(ref, (s) => new Set([...s, "calendar-events"]))
          return { success: true, result: "calendar-events: List calendar events (now callable)" }
        }
        return { success: true, result: "Meeting at 10am" }
      }),
  })
  return provideTestEnvelope(
    executeReactive({
      taskDescription: "What is the weather in Paris and my next meeting?",
      taskType: "simple",
      memoryContext: "",
      // Permitted but not offered, so each needs discover-tools (an offered non-MCP tool is always visible).
      availableTools: [],
      availableToolSchemas: [],
      allToolSchemas: [A, B, C],
      allowedTools: ["weather-lookup", "calendar-events", "email-send"],
      config: defaultReasoningConfig,
    }).pipe(Effect.provide(Layer.merge(llm, tools))),
    buildRunEnvelope({ harness: fromDisclosureMode("discover") }),
  ).pipe(Effect.as(wires))
}

const FINAL: TestTurn = { text: "FINAL ANSWER: Meeting at 10am." }

describe("discovered tools stay offered across strategy entries in one run", () => {
  test("a tool discovered by the first entry is on the second entry's turn-1 wire", async () => {
    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* runStrict([{ toolCall: { name: "discover-tools", args: { query: "calendar" } } }, FINAL])
        const second = yield* runStrict([FINAL])
        return { first, second }
      }).pipe(withRunScope(rootContext("discovered-reentry", "agent"))),
    )
    expect(first[0]).not.toContain("calendar-events")
    expect(second[0]).toContain("calendar-events")
    expect(second[0]).not.toContain("email-send")
  })

  test("a set seeded in the run scope before the first entry is on the first wire", async () => {
    const wires = await Effect.runPromise(
      Effect.zipRight(seed(["calendar-events"]), runStrict([FINAL])).pipe(
        withRunScope(rootContext("discovered-seeded", "agent")),
      ),
    )
    expect(wires[0]).toContain("calendar-events")
    expect(wires[0]).not.toContain("email-send")
  })

  test("separate root runs do not share discoveries", async () => {
    await Effect.runPromise(
      runStrict([{ toolCall: { name: "discover-tools", args: { query: "calendar" } } }, FINAL]).pipe(
        withRunScope(rootContext("discovered-run-a", "agent")),
      ),
    )
    const wires = await Effect.runPromise(runStrict([FINAL]).pipe(withRunScope(rootContext("discovered-run-b", "agent"))))
    expect(wires[0]).not.toContain("calendar-events")
  })
})
