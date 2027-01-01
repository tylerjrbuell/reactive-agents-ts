import { describe, expect, test } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { LLMService, TestLLMService, type StreamEvent, type LLMErrors } from "@reactive-agents/llm-provider"
import { executeReactive } from "../../src/strategies/reactive.js"
import { defaultReasoningConfig } from "../../src/types/config.js"
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js"
import { countUnresolvedSinceSuccess } from "../../src/kernel/capabilities/reflect/unresolved-steps.js"
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js"
import { initialKernelState, transitionState } from "../../src/kernel/state/kernel-state.js"
import { makeKernelContext, makeKernelInput, makeKernelRunOptions, makeKernelState } from "../../src/testing/kernel-fixtures.js"
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js"
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js"
import { TextParseDriver } from "@reactive-agents/tools"
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js"
import {
  countConsecutiveUnresolved,
  guardUnresolvedToolCall,
  UNRESOLVED_STEP_META,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js"

// F2 + Stage 3b 2d: unresolved tool-call-shaped replies keep tool schemas intact
// on the wire (zero `tools-withheld` schema stripping / KV-cache wipe); strike 1
// reprompts with the hint, and strike 2 terminates honestly (`tool_call_unresolved`,
// `status: "failed"`, empty output).

const TOOL_SCHEMA = {
  name: "web-search",
  description: "Search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
}
const SHAPED = '{"name":"not_a_real_tool","parameters":{"q":"x"}}'

function toolLayer() {
  return mockToolServiceLayer({
    execute: () =>
      Effect.succeed({ success: true, result: { results: [{ title: "hit", content: "data" }] } }),
    getTool: (name: string) =>
      Effect.succeed({ name, description: "t", parameters: [{ name: "query", type: "string", required: true }] }),
  })
}

function run(scenario: Parameters<typeof TestLLMService>[0], requiredTools: string[] = ["web-search"]) {
  const inner = TestLLMService(scenario)
  const toolCounts: number[] = []
  /** Per think call: the full wire text (system prompt + every message). */
  const wireTexts: string[] = []
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        toolCounts.push(request.tools?.length ?? 0)
        wireTexts.push(JSON.stringify({ system: request.systemPrompt, messages: request.messages }))
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>
      },
    }),
  )
  const result = Effect.runPromise(
    provideTestEnvelope(
      executeReactive({
        taskDescription: "find the answer",
        taskType: "simple",
        memoryContext: "",
        availableTools: ["web-search"],
        requiredTools,
        availableToolSchemas: [TOOL_SCHEMA],
        config: defaultReasoningConfig,
      }).pipe(Effect.provide(Layer.merge(llm, toolLayer()))),
    ),
  )
  return { toolCounts, wireTexts, result }
}

describe("countConsecutiveUnresolved (seam)", () => {
  const shaped = () => makeStep("thought", "x", UNRESOLVED_STEP_META)
  test("counts tail run, skips observations", () => {
    expect(countConsecutiveUnresolved([shaped(), makeStep("observation", "o"), shaped()])).toBe(2)
  })
  test("action step resets", () => {
    expect(countConsecutiveUnresolved([shaped(), shaped(), makeStep("action", "a")])).toBe(0)
  })
  test("untagged thought resets", () => {
    expect(countConsecutiveUnresolved([shaped(), makeStep("thought", "plain"), shaped()])).toBe(1)
  })
})

describe("countUnresolvedSinceSuccess (seam)", () => {
  const shaped = () => makeStep("thought", "x", UNRESOLVED_STEP_META)
  const obs = (success: boolean, toolName = "web-search") =>
    makeStep("observation", "o", {
      observationResult: { success, toolName, displayText: "o", category: "web-search", resultKind: "data", preserveOnCompaction: false, trustLevel: "trusted" },
    } as never)
  test("failed native call between shaped replies does not reset the total", () => {
    expect(countUnresolvedSinceSuccess([shaped(), makeStep("action", "a"), obs(false), shaped()])).toBe(2)
  })
  test("successful tool observation resets", () => {
    expect(countUnresolvedSinceSuccess([shaped(), makeStep("action", "a"), obs(true), shaped()])).toBe(1)
  })
  test("bookkeeping and meta tools (todo, discover-tools, brief, pulse, checkpoint) do not reset", () => {
    for (const meta of ["todo", "discover-tools", "brief", "pulse", "checkpoint"]) {
      expect(countUnresolvedSinceSuccess([shaped(), makeStep("action", "a"), obs(true, meta), shaped()])).toBe(2)
    }
  })
})

describe("unresolved-tool-call strike guard (runner)", () => {
  test("(a) two shaped replies terminate cleanly on strike 2 without ever stripping tool schemas", async () => {
    const { toolCounts, result } = run([
      { text: SHAPED },
      { text: SHAPED },
      { text: "FINAL ANSWER: the answer is 42." },
    ])
    const r = await result
    expect(toolCounts.length).toBe(2)
    expect(toolCounts.every((n) => n > 0)).toBe(true)
    expect(r.status).toBe("failed")
    expect(r.output == null || r.output === "").toBe(true)
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).toBe("tool_call_unresolved")
    expect(JSON.stringify(r.output)).not.toContain("not_a_real_tool")
  })

  test("(b) a real tool call resets the strike counter and keeps tool schemas intact", async () => {
    const { toolCounts, result } = run([
      { text: SHAPED },
      { toolCall: { name: "web-search", args: { query: "x" } } },
      { text: SHAPED },
      { text: "FINAL ANSWER: done" },
    ])
    await result
    expect(toolCounts.length).toBeGreaterThanOrEqual(2)
    expect(toolCounts.every((n) => n > 0)).toBe(true)
  })

  test("(c) persistent shape terminates honestly on strike 2 with tool_call_unresolved and intact tool schemas", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }])
    const r = await result
    expect(toolCounts.length).toBe(2)
    expect(toolCounts.every((n) => n > 0)).toBe(true)
    // Owner decision 2026-11-10: the harness never writes the answer. The run
    // fails with EMPTY output; the cause + what was attempted ride `error`.
    expect(r.output == null || r.output === "").toBe(true)
    expect(r.status).toBe("failed")
    expect(r.error ?? "").toContain("could not produce a valid tool call")
    expect(r.error ?? "").toContain("What was attempted:")
    expect(r.error ?? "").not.toContain("not_a_real_tool")
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).toBe("tool_call_unresolved")
  })

  test("(d) a single shaped reply then a valid call keeps tools offered", async () => {
    const { toolCounts, result } = run([
      { text: SHAPED },
      { toolCall: { name: "web-search", args: { query: "x" } } },
      { text: "FINAL ANSWER: done" },
    ])
    await result
    expect(toolCounts.every((n) => n > 0)).toBe(true)
  })
})

describe("Fix 2: strike accounting does not need strict consecutiveness (guard)", () => {
  const failedObs = () =>
    makeStep("observation", "failed", {
      observationResult: { success: false, toolName: "web-search", displayText: "x", category: "web-search", resultKind: "data", preserveOnCompaction: false, trustLevel: "trusted" },
    } as never)
  // shaped, native call that FAILED, then next shaped call hits strike 2.
  const altSteps = () => [
    makeStep("thought", SHAPED, UNRESOLVED_STEP_META),
    makeStep("action", "web-search({})"),
    failedObs(),
  ]
  const stateWith = (steps: ReturnType<typeof altSteps>) =>
    transitionState(initialKernelState(makeKernelRunOptions({ strategy: "react" })), { steps })
  const turn = { newSteps: [], newTokens: 0, newInputTokens: 0, newOutputTokens: 0, newCost: 0 }

  test("second shaped reply after a failed native call terminates honestly with tool_call_unresolved", async () => {
    const out = await Effect.runPromise(guardUnresolvedToolCall(stateWith(altSteps()), turn, SHAPED))
    expect(out?.status).toBe("failed")
    expect(out?.meta.terminatedBy).toBe("tool_call_unresolved")
  })
  test("a SUCCESSFUL call between shaped replies still resets (strike 1 returns null)", async () => {
    const steps = altSteps()
    steps[2] = makeStep("observation", "ok", {
      observationResult: { success: true, toolName: "web-search", displayText: "x", category: "web-search", resultKind: "data", preserveOnCompaction: false, trustLevel: "trusted" },
    } as never)
    const out = await Effect.runPromise(guardUnresolvedToolCall(stateWith(steps), turn, SHAPED))
    expect(out).toBeNull()
  })
})

describe("gap 1: shaped first reply never takes the trivial-exit fast path", () => {
  test("no required tools: hallucinated call as FIRST reply is not delivered end_turn", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }, { text: "FINAL ANSWER: the answer is 42." }], [])
    const r = await result
    // Fast path would end after ONE llm call with the JSON as output.
    expect(toolCounts.length).toBeGreaterThanOrEqual(2)
    expect(toolCounts.every((n) => n > 0)).toBe(true)
    expect(JSON.stringify(r.output)).not.toContain("not_a_real_tool")
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).not.toBe("end_turn")
  })
})

describe("gap 2: loop detector / loop-resolution do not preempt the strike guard", () => {
  test("no required tools: persistent shape terminates tool_call_unresolved on strike 2 with intact tool schemas", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }], [])
    const r = await result
    expect(toolCounts.length).toBe(2)
    expect(toolCounts.every((n) => n > 0)).toBe(true)
    // A protocol failure, not an abstention: empty output, failed, cause on error.
    expect(r.output == null || r.output === "").toBe(true)
    expect(r.status).toBe("failed")
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).toBe("tool_call_unresolved")
    const err = r.error ?? ""
    expect(err).toContain("could not produce a valid tool call")
    expect(err).not.toContain("not_a_real_tool")
    expect(err).not.toContain("unavailable name")
  })
})

describe("text-parse: tool reference and call grammar stay intact on the wire (zero schema stripping)", () => {
  const thinkSystemPrompt = async (strikes: number): Promise<string> => {
    let system = ""
    const inner = TestLLMService([{ text: "plain prose" }])
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        stream: (request) => {
          system = request.systemPrompt ?? ""
          return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>
        },
      }),
    )
    const shaped = Array.from({ length: strikes }, () => makeStep("thought", SHAPED, UNRESOLVED_STEP_META))
    const state = makeKernelState({ steps: shaped })
    const context = makeKernelContext({
      input: makeKernelInput({ task: "find the answer", availableToolSchemas: [TOOL_SCHEMA], requiredTools: ["web-search"] }),
      profile: CONTEXT_PROFILES.local,
      toolCallingDriver: new TextParseDriver(),
    })
    await Effect.runPromise(provideTestEnvelope(handleThinking(state, context).pipe(Effect.provide(llm))))
    return system
  }

  test("both turn 0 and post-strike turns keep the tool reference and call grammar intact", async () => {
    const offered = await thinkSystemPrompt(0)
    expect(offered).toContain("Available Tools")
    expect(offered).toContain("web-search")
    expect(offered).toContain("How to Call a Tool")
    const postStrike = await thinkSystemPrompt(2)
    expect(postStrike).toContain("web-search")
    expect(postStrike).toContain("Available Tools")
    expect(postStrike).toContain("How to Call a Tool")
  })
})
