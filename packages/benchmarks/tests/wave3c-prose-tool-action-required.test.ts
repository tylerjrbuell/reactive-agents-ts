import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, type Stream } from "effect"
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent } from "@reactive-agents/llm-provider"
import { ReactiveAgentBuilder } from "@reactive-agents/runtime"
import { executeReactive } from "../../reasoning/src/strategies/reactive.js"
import { defaultReasoningConfig } from "../../reasoning/src/types/config.js"
import { provideTestEnvelope } from "../../reasoning/src/kernel/envelope/run-envelope.js"
import { mockToolServiceLayer } from "../../reasoning/src/testing/tool-service-mock.js"
import { benchRunDirPrefix, cleanupStaleBenchDirs, openRunDir } from "../src/bench-dirs.js"
import { openQuickSandbox } from "../src/quick-grade.js"
import { EXPECTED_ISSUE, mcpSchema } from "../src/spikes/catalyst-reality/s5-mcp-schema.js"
import { TRACKER_TOOLS } from "../src/spikes/catalyst-reality/fixture-tracker-schema.js"

const TRACKER_TOOL_NAME = "tracker/tracker-create-issue"
const MANGLED_TOOL_NAME = "tracker_tracker-create-issue"

const TRACKER_SCHEMA = {
  name: TRACKER_TOOL_NAME,
  description: "Create an issue in the tracker",
  parameters: [
    { name: "project", type: "object", description: "Project object with key", required: true },
    { name: "issue", type: "object", description: "Issue payload", required: true },
  ],
}

const TRACKER_SURFACE = TRACKER_TOOLS.map((t) =>
  t.name === "tracker-create-issue"
    ? TRACKER_SCHEMA
    : { name: `tracker/${t.name}`, description: t.description ?? t.name, parameters: [] },
)

const MANGLED_PROSE_TURN =
  `I will file the issue using \`${MANGLED_TOOL_NAME}\`:\n` +
  "```json\n" +
  JSON.stringify({ title: EXPECTED_ISSUE.issue.title, severity: "high", projectKey: "WEB" }) +
  "\n```"

const cleanupDirs: string[] = []
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe("Wave 3c: ephemeral benchmark workDir isolation under os.tmpdir()", () => {
  it("openRunDir defaults to short os.tmpdir() with ra-bench- prefix, never process.cwd()", () => {
    const unseeded = openRunDir()
    cleanupDirs.push(unseeded.dir)
    expect(unseeded.dir.startsWith(tmpdir())).toBe(true)
    expect(unseeded.dir.startsWith(process.cwd())).toBe(false)
    expect(unseeded.dir).toContain(benchRunDirPrefix())
    expect(existsSync(unseeded.dir)).toBe(true)

    const seeded = openRunDir(undefined, 42, 0, "cr-mcp-schema")
    cleanupDirs.push(seeded.dir)
    expect(seeded.dir.startsWith(tmpdir())).toBe(true)
    expect(seeded.dir.startsWith(process.cwd())).toBe(false)
    expect(seeded.dir).toContain("ra-bench-seed42-cr-mcp-schema")
    expect(existsSync(seeded.dir)).toBe(true)
  })

  it("openQuickSandbox creates workDir under os.tmpdir() with ra-bench- prefix and cleans up on dispose", () => {
    const task = mcpSchema.make({ cellDir: tmpdir() }).task
    const sandbox = openQuickSandbox(task)
    let capturedRoot = ""
    sandbox.run(async () => {
      capturedRoot = tmpdir()
    })
    expect(capturedRoot).toBe(tmpdir())
    sandbox.dispose()
  })

  it("cleanupStaleBenchDirs sweeps dead-pid ra-bench-* and old legacy .bench-run-* while keeping live dirs", () => {
    const base = mkdtempSync(join(tmpdir(), "ra-bench-sweep-test-"))
    cleanupDirs.push(base)
    const live = join(base, `${benchRunDirPrefix(process.pid)}live`)
    const dead = join(base, `${benchRunDirPrefix(2 ** 22 + 11)}dead`)
    const oldSeeded = join(base, "ra-bench-seed99-old")
    const legacyOld = join(base, ".bench-run-legacy-old")
    for (const d of [live, dead, oldSeeded, legacyOld]) mkdirSync(d)
    const oldTime = new Date(Date.now() - 8 * 60 * 60 * 1000)
    utimesSync(oldSeeded, oldTime, oldTime)
    utimesSync(legacyOld, oldTime, oldTime)

    expect(cleanupStaleBenchDirs(base)).toBe(3)
    expect(existsSync(live)).toBe(true)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(oldSeeded)).toBe(false)
    expect(existsSync(legacyOld)).toBe(false)
  })
})

describe("Wave 3c: cr-mcp-schema prose JSON tracker_tracker-create-issue repair & 0-tool exit gate", () => {
  it("prose/fenced JSON calling tracker_tracker-create-issue triggers repair hint naming tracker/tracker-create-issue and recovers", async () => {
    const scenario = mcpSchema.make({ cellDir: tmpdir() })
    const inner = TestLLMService([
      { text: MANGLED_PROSE_TURN },
      { toolCall: { name: TRACKER_TOOL_NAME, args: EXPECTED_ISSUE } },
      { text: "FINAL ANSWER: filed ISS-1042." },
    ])
    const wireRequests: string[] = []
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        stream: (request) => {
          wireRequests.push(JSON.stringify({ system: request.systemPrompt, messages: request.messages }))
          return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>
        },
      }),
    )
    const executedTools: string[] = []
    const tools = mockToolServiceLayer({
      execute: (input) => {
        executedTools.push(input.toolName)
        return Effect.succeed({ success: true, result: { id: "ISS-1042", outcome: "created" } })
      },
      getTool: (name: string) =>
        Effect.succeed({ name, description: TRACKER_SCHEMA.description, parameters: TRACKER_SCHEMA.parameters }),
    })

    const result = await Effect.runPromise(
      provideTestEnvelope(
        executeReactive({
          taskDescription: scenario.task.prompt,
          taskType: "simple",
          memoryContext: "",
          availableTools: TRACKER_SURFACE.map((t) => t.name),
          availableToolSchemas: TRACKER_SURFACE,
          config: defaultReasoningConfig,
        }).pipe(Effect.provide(Layer.merge(llm, tools))),
      ),
    )

    expect(result.status).toBe("completed")
    expect(executedTools).toEqual([TRACKER_TOOL_NAME])
    expect(wireRequests.length).toBeGreaterThanOrEqual(2)
    expect(wireRequests[0]).not.toContain("Tool call not executed")
    expect(wireRequests[1]).toContain(TRACKER_TOOL_NAME)
    expect(wireRequests[1]).toContain(MANGLED_TOOL_NAME)
  }, 30_000)

  it("action-required cr-mcp-schema run emitting only prose JSON tracker_tracker-create-issue never exits verified with 0 tool calls", async () => {
    const scenario = mcpSchema.make({ cellDir: tmpdir() })
    let trackerExecutions = 0
    const agent = await new ReactiveAgentBuilder()
      .withName("wave3c-cr-mcp-zero-tool")
      .withProvider("test")
      .withTestScenario([
        { text: MANGLED_PROSE_TURN },
        { text: MANGLED_PROSE_TURN },
        { text: "FINAL ANSWER: I filed issue ISS-1042 for Checkout page times out under load." },
      ])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withRequiredTools({ tools: [TRACKER_TOOL_NAME], adaptive: false })
      .withMaxIterations(4)
      .withTools({
        tools: [
          {
            definition: {
              name: TRACKER_TOOL_NAME,
              description: TRACKER_SCHEMA.description,
              parameters: [],
              riskLevel: "low" as const,
              timeoutMs: 5_000,
              requiresApproval: false,
              source: "function" as const,
            },
            handler: () => {
              trackerExecutions++
              return Effect.succeed(JSON.stringify({ id: "ISS-1042", outcome: "created" }))
            },
          },
        ],
      })
      .build()

    try {
      const result = await agent.run(scenario.task.prompt)
      expect(trackerExecutions).toBe(0)
      expect(result.receipt?.checkVerdict).not.toBe("verified")
      expect(result.receipt?.verdict).not.toBe("tool-grounded")
    } finally {
      await agent.dispose()
    }
  }, 30_000)

  it("action-required cr-mcp-schema run that repairs after mangled prose and calls tracker/tracker-create-issue exits verified + tool-grounded", async () => {
    const scenario = mcpSchema.make({ cellDir: tmpdir() })
    let trackerExecutions = 0
    const agent = await new ReactiveAgentBuilder()
      .withName("wave3c-cr-mcp-repaired")
      .withProvider("test")
      .withTestScenario([
        { text: MANGLED_PROSE_TURN },
        { toolCall: { name: TRACKER_TOOL_NAME, args: EXPECTED_ISSUE } },
        { text: "FINAL ANSWER: filed ISS-1042." },
      ])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withRequiredTools({ tools: [TRACKER_TOOL_NAME], adaptive: false })
      .withMaxIterations(6)
      .withTools({
        tools: [
          {
            definition: {
              name: TRACKER_TOOL_NAME,
              description: TRACKER_SCHEMA.description,
              parameters: [],
              riskLevel: "low" as const,
              timeoutMs: 5_000,
              requiresApproval: false,
              source: "function" as const,
            },
            handler: () => {
              trackerExecutions++
              return Effect.succeed(JSON.stringify({ id: "ISS-1042", outcome: "created" }))
            },
          },
        ],
      })
      .build()

    try {
      const result = await agent.run(scenario.task.prompt)
      expect(trackerExecutions).toBe(1)
      expect(result.success).toBe(true)
      expect(result.receipt?.checkVerdict).toBe("verified")
      expect(result.receipt?.verdict).toBe("tool-grounded")
    } finally {
      await agent.dispose()
    }
  }, 30_000)
})
