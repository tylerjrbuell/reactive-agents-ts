// TDD tests for Path C Wave 3c: underscore-mangled prose/fenced-JSON
// pseudo-tool-calls uniquely normalizing to a visible slash tool trigger a
// reactive repair hint naming the exact tool with 0 prompt tokens added on
// native tool calls.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type StreamEvent, type LLMErrors } from "@reactive-agents/llm-provider";
import { createToolCallResolver } from "@reactive-agents/tools";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { resolveAssistantTurn } from "../../src/kernel/capabilities/reason/assistant-turn.js";
import { isToolCallShaped } from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { lastCallNotRunHint, mangledToolRepairHint, unavailableToolsOf } from "../../src/kernel/capabilities/reason/unavailable-tool-hint.js";
import {
  detectMangledSlashToolCalls,
  normalizeMangledSlashToolName,
} from "../../src/kernel/capabilities/reason/mangled-tool-call.js";

const TRACKER_CREATE = {
  name: "tracker/tracker-create-issue",
  description: "Create a new issue in the tracker",
  parameters: [
    { name: "title", type: "string", description: "Issue title", required: true },
    { name: "body", type: "string", description: "Issue body", required: false },
  ],
};

const TRACKER_LIST = {
  name: "tracker/tracker-list-issues",
  description: "List issues in the tracker",
  parameters: [],
};

const SURFACE = [TRACKER_CREATE, TRACKER_LIST];

function runWithWireCapture(scenario: Parameters<typeof TestLLMService>[0]) {
  const inner = TestLLMService(scenario);
  const wireRequests: string[] = [];
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        wireRequests.push(JSON.stringify({ system: request.systemPrompt, messages: request.messages }));
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }),
  );
  const tools = mockToolServiceLayer({
    execute: () => Effect.succeed({ success: true, result: { id: "ISS-7", title: "Login crash" } }),
    getTool: (name: string) =>
      Effect.succeed({ name, description: "tracker tool", parameters: TRACKER_CREATE.parameters }),
  });
  const result = Effect.runPromise(
    provideTestEnvelope(
      executeReactive({
        taskDescription: "Use tracker/tracker-create-issue to create an issue for the login crash bug.",
        taskType: "simple",
        memoryContext: "",
        availableTools: SURFACE.map((t) => t.name),
        availableToolSchemas: SURFACE,
        config: defaultReasoningConfig,
      }).pipe(Effect.provide(Layer.merge(llm, tools))),
    ),
  );
  return { wireRequests, result };
}

describe("Path C Wave 3c: underscore-mangled prose/fenced-JSON pseudo-tool-call repair", () => {
  const PROSE_FENCED_PAYLOAD =
    "I will create the issue using `tracker_tracker-create-issue`:\n" +
    "```json\n" +
    '{"summary": "Login crash", "priority": "high"}\n' +
    "```";

  const FENCED_CALL_JSON =
    "```json\n" +
    '{"name": "tracker_tracker-create-issue", "arguments": {"summary": "Login crash"}}\n' +
    "```";

  it("normalizeMangledSlashToolName uniquely normalizes slash tools and rejects ambiguous matches", () => {
    expect(normalizeMangledSlashToolName("tracker_tracker-create-issue", SURFACE)).toBe("tracker/tracker-create-issue");
    expect(normalizeMangledSlashToolName("tracker_tracker_create_issue", SURFACE)).toBe("tracker/tracker-create-issue");
    expect(normalizeMangledSlashToolName("tracker/tracker-create-issue", SURFACE)).toBeUndefined();
    const ambiguousSurface = [
      { name: "a/b_c", description: "first", parameters: [] },
      { name: "a_b/c", description: "second", parameters: [] },
    ];
    expect(normalizeMangledSlashToolName("a_b_c", ambiguousSurface)).toBeUndefined();
    expect(detectMangledSlashToolCalls(FENCED_CALL_JSON, SURFACE)).toEqual([
      { mangled: "tracker_tracker-create-issue", resolved: "tracker/tracker-create-issue" },
    ]);
    // A tool named in prose next to a fenced payload is a mention, not a call.
    expect(detectMangledSlashToolCalls(PROSE_FENCED_PAYLOAD, SURFACE)).toEqual([]);
    expect(mangledToolRepairHint([{ mangled: "tracker_tracker-create-issue", resolved: "tracker/tracker-create-issue" }])).toContain(
      "tracker/tracker-create-issue",
    );
  });

  it("isToolCallShaped recognizes a fenced JSON call, not prose that mentions the tool next to a JSON payload", () => {
    expect(isToolCallShaped(FENCED_CALL_JSON, SURFACE)).toBe(true);
    expect(isToolCallShaped(PROSE_FENCED_PAYLOAD, SURFACE)).toBe(false);
  });

  it("isToolCallShaped does NOT trigger on ambiguous slash-tool collisions or plain prose without JSON/call syntax", () => {
    const ambiguousSurface = [
      { name: "a/b_c", description: "first", parameters: [] },
      { name: "a_b/c", description: "second", parameters: [] },
    ];
    const ambiguousProse = "Using `a_b_c`:\n```json\n{\"x\": 1}\n```";
    expect(isToolCallShaped(ambiguousProse, ambiguousSurface)).toBe(false);

    const plainProse = "I checked tracker_tracker-create-issue in the documentation and it creates issues.";
    expect(isToolCallShaped(plainProse, SURFACE)).toBe(false);
  });

  it("resolveAssistantTurn classifies a mangled call written as text as unresolved-tool-call naming the exact slash tool", async () => {
    const resolver = createToolCallResolver({ mode: "native" });
    const TEXT_CALL = 'I will create it now: {"tracker_tracker-create-issue": {"title": "Login crash"}}';
    const turn = await Effect.runPromise(
      resolveAssistantTurn({
        resolver,
        nativeCalls: [],
        content: TEXT_CALL,
        stopReason: "end_turn",
        surface: SURFACE,
        thought: TEXT_CALL,
      }),
    );

    expect(turn.meta.disposition).toBe("unresolved");
    expect(turn.resolution?.result._tag).toBe("thinking");
    if (turn.resolution?.result._tag === "thinking") {
      expect(turn.resolution.result.reason).toBe("unresolved-tool-call");
      expect(turn.resolution.result.content).toContain("tracker/tracker-create-issue");
    }
  });

  it("lastCallNotRunHint emits a concise reactive repair hint naming tracker/tracker-create-issue for fenced JSON", () => {
    const unavailable = unavailableToolsOf({
      nativeCallNames: [],
      text: FENCED_CALL_JSON,
      universe: SURFACE,
      knownNames: SURFACE.map((t) => t.name),
    });
    const hint = lastCallNotRunHint({
      shaped: true,
      unavailable,
      callable: SURFACE,
      resolved: FENCED_CALL_JSON,
      raw: FENCED_CALL_JSON,
    });

    expect(hint).toBeDefined();
    expect(hint).toContain("tracker/tracker-create-issue");
    expect(hint).toContain("tracker_tracker-create-issue");
  });

  it("end-to-end: prose/fenced-JSON tracker_tracker-create-issue triggers reactive repair hint naming tracker/tracker-create-issue", async () => {
    const { wireRequests, result } = runWithWireCapture([
      { text: FENCED_CALL_JSON },
      { toolCall: { name: TRACKER_CREATE.name, args: { title: "Login crash", body: "Crash on login" } } },
      { text: "FINAL ANSWER: Created issue ISS-7 for the login crash." },
    ]);

    const r = await result;
    expect(r.status).toBe("completed");
    expect(wireRequests.length).toBeGreaterThanOrEqual(2);
    // Turn 0 (before any mangled prose) has NO repair hint.
    expect(wireRequests[0]).not.toContain("Tool call not executed");
    // Turn 1 (after mangled prose) receives the reactive repair hint naming the exact slash tool.
    expect(wireRequests[1]).toContain("tracker/tracker-create-issue");
    expect(wireRequests[1]).toContain("tracker_tracker-create-issue");
  });

  // Recorded 2027-01 docs-worker shape (iteration 7): after native calls worked,
  // a finished markdown answer mentioned wire names in backticks and in call
  // form next to one ts fence, and was discarded as an unresolved tool call.
  it("end-to-end: after a native call, a finished answer that mentions wire names ends the run as written", async () => {
    const answer = [
      "I explored the tracker and found the following.",
      "",
      "## How issues are created",
      "",
      "The server exposes `tracker_tracker-create-issue`, `tracker_tracker-list-issues(project)` and `get_issue(id)`.",
      "",
      "```ts",
      'const agent = await Agents.create().withTools({ allowedTools: ["tracker/tracker-list-issues"] }).build();',
      'const { answer } = await agent.run("task");',
      "```",
      "",
      "Each issue has a title, a body and a state.",
    ].join("\n");
    const { wireRequests, result } = runWithWireCapture([
      { toolCall: { name: TRACKER_CREATE.name, args: { title: "Login crash", body: "Crash on login" } } },
      { text: answer },
    ]);

    const r = await result;
    expect(r.status).toBe("completed");
    expect(r.output).toBe(answer);
    expect(wireRequests).toHaveLength(2);
  });

  it("adds 0 prompt tokens on native tool calls (no repair hint emitted)", async () => {
    const { wireRequests, result } = runWithWireCapture([
      { toolCall: { name: TRACKER_CREATE.name, args: { title: "Login crash", body: "Crash on login" } } },
      { text: "FINAL ANSWER: Created issue ISS-7 for the login crash." },
    ]);

    const r = await result;
    expect(r.status).toBe("completed");
    for (const req of wireRequests) {
      expect(req).not.toContain("Tool call not executed");
      expect(req).not.toContain("was written in text");
      expect(req).not.toContain("Invoke the exact tool");
    }
  });
});
