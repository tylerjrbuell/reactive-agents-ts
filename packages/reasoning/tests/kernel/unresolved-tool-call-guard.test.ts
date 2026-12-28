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
  shouldWithholdTools,
  UNRESOLVED_STEP_META,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js"

// F2 (2026-10-29-text-tool-call-root-cause.md): two consecutive tool-call-shaped
// unresolved replies => the NEXT think call ships with NO tools; a third shaped
// reply terminates honestly (terminatedBy "tool_call_unresolved"), never the JSON.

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
  test("(a) request after two shaped replies has no tools; plain prose then answers", async () => {
    const { toolCounts, result } = run([
      { text: SHAPED },
      { text: SHAPED },
      { text: "FINAL ANSWER: the answer is 42." },
    ])
    const r = await result
    expect(toolCounts.length).toBeGreaterThanOrEqual(3)
    expect(toolCounts[0]).toBeGreaterThan(0)
    expect(toolCounts[1]).toBeGreaterThan(0)
    expect(toolCounts[2]).toBe(0)
    expect(JSON.stringify(r.output)).not.toContain("not_a_real_tool")
  })

  test("(a2) the withheld call's projected turn states the outstanding requirement as a fact, never a call directive", async () => {
    const { toolCounts, wireTexts, result } = run([
      { text: SHAPED },
      { text: SHAPED },
      { text: "FINAL ANSWER: the answer is 42." },
    ])
    await result
    expect(toolCounts[2]).toBe(0)
    const directive = "call the `web-search` tool"
    // Turn 0 never mutates msg[0] with outstanding requirements; on Turn 1 (tools offered) the directive renders.
    expect(wireTexts[0]).not.toContain("Outstanding requirements:")
    expect(wireTexts[1]).toContain(directive)
    // Withheld turn: zero schemas, so no "call X" text anywhere on the wire...
    expect(wireTexts[2]).not.toContain(directive)
    // ...but the requirement is still stated as not yet satisfied.
    expect(wireTexts[2]).toContain("not yet satisfied")
    expect(wireTexts[2]).toContain("tool:web-search")
  })

  test("(b) a real tool call resets the strike counter", async () => {
    // shaped, real call, shaped, answer: never two CONSECUTIVE strikes, so the
    // strike guard never withholds tools. (The exit gate's answer turn may:
    // a low-delta plateau here gets one tool-free "write the answer" call,
    // which is told apart by its guidance — never the strike instruction.)
    const { toolCounts, wireTexts, result } = run([
      { text: SHAPED },
      { toolCall: { name: "web-search", args: { query: "x" } } },
      { text: SHAPED },
      { text: "FINAL ANSWER: done" },
    ])
    await result
    expect(toolCounts.length).toBeGreaterThanOrEqual(2)
    expect(toolCounts.slice(0, 3).every((n) => n > 0)).toBe(true)
    expect(wireTexts.some((w) => w.includes("tool-call text that could not be executed"))).toBe(false)
    toolCounts.forEach((n, i) => {
      if (n === 0) expect(wireTexts[i]).toContain("Tools are not available on this turn")
    })
  })

  test("(c) persistent shape terminates honestly with the marker", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }])
    const r = await result
    expect(toolCounts[2]).toBe(0)
    // Owner decision 2026-11-10: the harness never writes the answer. The run
    // fails with EMPTY output; the cause + what was attempted ride `error`.
    expect(r.output == null || r.output === "").toBe(true)
    expect(r.status).toBe("failed")
    expect(r.error ?? "").toContain("could not produce a valid tool call")
    expect(r.error ?? "").toContain("What was attempted:")
    expect(r.error ?? "").not.toContain("not_a_real_tool")
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).toBe("tool_call_unresolved")
  })

  test("(e) N7: tools are withheld for ONE call; after the prose reply the next call offers tools again", async () => {
    // 2026-11-06 N1-N3 verdict N7 (cogito rw-4 r0/r2 shape): the withhold read a
    // count only a tool SUCCESS resets, so after the second strike-2 every later
    // call stayed withheld and the run abstained.
    const prose = { text: "I could not run the search yet; I will try the tool properly." }
    const { toolCounts, result } = run([
      { text: SHAPED },
      { text: SHAPED },
      prose,
      { text: SHAPED },
      prose,
      { toolCall: { name: "web-search", args: { query: "x" } } },
      { text: "FINAL ANSWER: the answer is 42." },
    ])
    await result
    expect(toolCounts.length).toBeGreaterThanOrEqual(6)
    expect(toolCounts[2]).toBe(0)
    expect(toolCounts[3]).toBeGreaterThan(0)
    expect(toolCounts[4]).toBe(0)
    expect(toolCounts[5]).toBeGreaterThan(0)
  })

  test("(e2) N7 seam: a prose thought after the latest shaped reply ends the withhold", () => {
    const shapedStep = () => makeStep("thought", SHAPED, UNRESOLVED_STEP_META)
    const struck = makeKernelState({ steps: [shapedStep(), shapedStep()] })
    expect(shouldWithholdTools(struck)).toBe(true)
    const answered = makeKernelState({ steps: [shapedStep(), shapedStep(), makeStep("thought", "plain prose")] })
    expect(shouldWithholdTools(answered)).toBe(false)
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
  // shaped, native call that FAILED, shaped: consecutive count is 1, total is 2.
  const altSteps = () => [
    makeStep("thought", SHAPED, UNRESOLVED_STEP_META),
    makeStep("action", "web-search({})"),
    failedObs(),
    makeStep("thought", SHAPED, UNRESOLVED_STEP_META),
  ]
  const stateWith = (steps: ReturnType<typeof altSteps>) =>
    transitionState(initialKernelState(makeKernelRunOptions({ strategy: "react" })), { steps })
  const turn = { newSteps: [], newTokens: 0, newInputTokens: 0, newOutputTokens: 0, newCost: 0 }

  test("failed native call between shaped replies still withholds tools", () => {
    expect(shouldWithholdTools(stateWith(altSteps()))).toBe(true)
  })
  test("third shaped reply terminates honestly even with a failed call between", async () => {
    const out = await Effect.runPromise(guardUnresolvedToolCall(stateWith(altSteps()), turn, SHAPED))
    expect(out?.meta.terminatedBy).toBe("tool_call_unresolved")
  })
  test("a SUCCESSFUL call between shaped replies still resets", () => {
    const steps = altSteps()
    steps[2] = makeStep("observation", "ok", {
      observationResult: { success: true, toolName: "web-search", displayText: "x", category: "web-search", resultKind: "data", preserveOnCompaction: false, trustLevel: "trusted" },
    } as never)
    expect(shouldWithholdTools(stateWith(steps))).toBe(false)
  })
})

describe("gap 1: shaped first reply never takes the trivial-exit fast path", () => {
  test("no required tools: hallucinated call as FIRST reply is not delivered end_turn", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }, { text: "FINAL ANSWER: the answer is 42." }], [])
    const r = await result
    // Fast path would end after ONE llm call with the JSON as output.
    expect(toolCounts.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(r.output)).not.toContain("not_a_real_tool")
    expect((r.metadata as Record<string, unknown>).rawTerminatedBy).not.toBe("end_turn")
  })
})

describe("gap 2: loop detector / loop-resolution do not preempt the strike guard", () => {
  test("no required tools: persistent shape terminates tool_call_unresolved, no JSON or hint leak", async () => {
    const { toolCounts, result } = run([{ text: SHAPED }], [])
    const r = await result
    expect(toolCounts[2]).toBe(0) // tools withheld before honest termination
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

// A text-parse model's only tool channel is the system prompt (tool reference +
// the driver's call grammar). A withheld call must show neither, or the prompt
// steers toward a call the turn cannot make. Driven at the think phase with a
// struck state: on text-parse the runner has no tool-call resolver, so no
// scripted reply strikes there; the state carries the strikes instead.
describe("text-parse: a tools-withheld call carries no tool reference", () => {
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

  test("offered call lists the required tool; the withheld call names no tool and teaches no grammar", async () => {
    const offered = await thinkSystemPrompt(0)
    expect(offered).toContain("Available Tools")
    expect(offered).toContain("web-search")
    expect(offered).toContain("How to Call a Tool")
    const withheld = await thinkSystemPrompt(2)
    expect(withheld).not.toContain("web-search")
    expect(withheld).not.toContain("Available Tools")
    expect(withheld).not.toContain("How to Call a Tool")
  })
})
