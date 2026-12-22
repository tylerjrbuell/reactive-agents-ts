// Run: bun run repo test packages/reasoning/tests/f4-repair-not-refuse.test.ts
//
// Skills Spec 12.5 F4 (repair, not refuse): a native-fc call to a permitted,
// cataloged tool that is NOT on the current think surface runs in the same
// iteration (no discover-tools hop) and its name joins the run's discovered
// set so the next iteration's surface keeps it. A name outside the live
// catalog is still refused by availableToolGuard and never recorded.
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Ref, Stream } from "effect"
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider"
import { rootContext } from "@reactive-agents/core"
import { withRunScope } from "@reactive-agents/core/internal/run-scope"
import { currentDiscoveredToolsStore } from "@reactive-agents/tools"
import { resolvableSurface } from "../src/kernel/capabilities/act/repair-discovery.js"
import type { ToolSchema } from "../src/kernel/capabilities/attend/tool-formatting.js"
import { fromDisclosureMode } from "../src/harness-config.js"
import { executeReactive } from "../src/strategies/reactive.js"
import { defaultReasoningConfig } from "../src/types/config.js"
import { buildRunEnvelope, provideTestEnvelope } from "../src/kernel/envelope/run-envelope.js"
import { mockToolServiceLayer } from "../src/testing/tool-service-mock.js"

const schema = (name: string, description = `${name} tool`): ToolSchema => ({ name, description, parameters: [] })

const A = schema("weather-lookup", "Look up the current weather forecast for a city")
const B = schema("calendar-events", "List calendar events")
const C = schema("email-send", "Send an email")

const FINAL: TestTurn = { text: "FINAL ANSWER: Meeting at 10am." }

/** One lazy-disclosure reactive run; records executed tool names, per-call wires and the final discovered set. */
const runLazy = (turns: TestTurn[]) =>
  Effect.gen(function* () {
    const inner = TestLLMService(turns)
    const wires: string[][] = []
    const executed: string[] = []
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
    const tools = mockToolServiceLayer({
      execute: (req) =>
        Effect.sync(() => {
          executed.push(req.toolName)
          return { success: true, result: "Meeting at 10am" }
        }),
    })
    yield* provideTestEnvelope(
      executeReactive({
        taskDescription: "What is the weather in Paris and my next meeting?",
        taskType: "simple",
        memoryContext: "",
        availableTools: [A, B, C].map((t) => t.name),
        availableToolSchemas: [A, C],
        allToolSchemas: [A, B, C],
        allowedTools: ["weather-lookup", "calendar-events", "email-send"],
        config: defaultReasoningConfig,
      }).pipe(Effect.provide(Layer.merge(llm, tools))),
      buildRunEnvelope({ harness: fromDisclosureMode("discover") }),
    )
    const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore)
    return { wires, executed, discovered }
  }).pipe(withRunScope(rootContext(`f4-${Math.random()}`, "agent")), Effect.runPromise)

describe("F4 repair-not-refuse (native-fc direct call to a pruned permitted tool)", () => {
  test("pruned permitted tool executes at once and joins the discovered set", async () => {
    const { wires, executed, discovered } = await runLazy([
      { toolCall: { name: "calendar-events", args: {} } },
      FINAL,
    ])
    expect(wires[0]).not.toContain("calendar-events")
    expect(executed).toContain("calendar-events")
    expect(executed).not.toContain("discover-tools")
    expect(discovered.has("calendar-events")).toBe(true)
    expect(wires[1]).toContain("calendar-events")
  })

  test("the resolvable surface never re-admits a contract-denied tool", () => {
    const names = resolvableSurface([A], [A, B, C], ["email-send"]).map((s) => s.name)
    expect(names).toEqual(["weather-lookup", "calendar-events"])
  })

  test("a name outside the live catalog is refused and never recorded", async () => {
    const { executed, discovered } = await runLazy([
      { toolCall: { name: "ghost-tool", args: {} } },
      FINAL,
    ])
    expect(executed).not.toContain("ghost-tool")
    expect(discovered.has("ghost-tool")).toBe(false)
    expect(discovered.size).toBe(0)
  })
})
