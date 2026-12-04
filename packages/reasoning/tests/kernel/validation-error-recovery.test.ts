// Run: bun test packages/reasoning/tests/kernel/validation-error-recovery.test.ts --timeout 20000
//
// Recorded run 01M8QTCZ80WW9NVSETNA2QCXP3 (2026-12-01, qwen3:4b, Notion MCP):
// two `notion-create-pages` calls failed the server's input validation. The
// recovery hint said "Check argument format. Review the expected parameters
// above." and showed no parameters, so the retry was another guess. The
// repeated-identical-failure redirect then said "Try an alternate path now:
// notion/notion-update-page": the wrong tool for a create, named only because
// both names read as "write on notion". A tool whose arguments were rejected
// needs corrected arguments, not a different tool.
//
// The pins, zero-token (scripted provider, mock tool service):
//   (a) the failed tool_result shows the failing tool's own parameter schema:
//       names, types, required, nested item properties, bounded length;
//   (b) the redirect asks for corrected arguments on the SAME tool and names
//       no alternate;
//   CONTROL: a non-validation failure keeps the alternate-tool redirect.
//
// RED-ON-CUT (verified, then restored): drop the `toolSchema` argument in
// tool-observe.ts and (a) fails; drop the `argumentRejected` filter in
// recovery-steering.ts and (b) fails while the CONTROL still passes.

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { toTraceEvent, type TraceEvent } from "@reactive-agents/trace";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import type { KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";
import { getRecoveryHint, isArgumentValidationError } from "../../src/kernel/capabilities/act/recovery-hint.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { formatToolParametersForRecovery } from "../../src/kernel/capabilities/attend/recovery-schema.js";

const CREATE = "notion/notion-create-pages";
const UPDATE = "notion/notion-update-page";

/** The validation error the Notion MCP server returned in the recorded run. */
const VALIDATION_ERROR =
  "MCP tool notion-create-pages failed: Input validation error: Invalid arguments for tool notion-create-pages: " +
  'pages.0: Invalid input: expected object, received string, creation_mode: Invalid input: expected "draft", parent: Invalid input';

const CREATE_SCHEMA: ToolSchema = {
  name: CREATE,
  description: "Create one or more Notion pages.",
  parameters: [
    {
      name: "pages",
      type: "array",
      description: "The pages to create.",
      required: true,
      items: {
        type: "object",
        properties: {
          properties: { type: "object", description: "Page properties; title goes here." },
          content: { type: "string", description: "Markdown body." },
        },
        required: ["properties"],
      },
    },
    { name: "parent", type: "object", description: "Where to create the pages.", required: false },
    { name: "creation_mode", type: "string", description: "Mode.", required: false, enum: ["draft"] },
  ],
};

const UPDATE_SCHEMA: ToolSchema = {
  name: UPDATE,
  description: "Update a Notion page.",
  parameters: [{ name: "page_id", type: "string", description: "Page id.", required: true }],
};

// A second create-group tool: the alternate a non-validation failure may name.
// (`UPDATE` no longer qualifies: a failed create is never recovered by an
// update, 2026-12-04 exit-gate-false-outstanding.)
const SIBLING = "notion/notion-create-comment";
const SIBLING_SCHEMA: ToolSchema = {
  name: SIBLING,
  description: "Create a Notion comment.",
  parameters: [{ name: "page_id", type: "string", description: "Page id.", required: true }],
};

let padN = 0;
const pad = (): string => {
  padN += 1;
  return Array.from({ length: 450 }, (_, i) => `v${padN}x${i}`).join(" ");
};
const call = (name: string, args: Record<string, unknown>) => ({ text: pad(), toolCall: { name, args } });

async function run(
  errorText: string,
  turns: Parameters<typeof TestLLMServiceLayer>[0],
): Promise<readonly TraceEvent[]> {
  const input: KernelInput = {
    task: "Create a markdown report in a new Notion page.",
    availableToolSchemas: [CREATE_SCHEMA, UPDATE_SCHEMA, SIBLING_SCHEMA],
    contextProfile: { tier: "local" },
  } as KernelInput;
  const opts: KernelRunOptions = {
    maxIterations: 6,
    strategy: "reactive",
    kernelType: "react",
    taskId: "validation-error-recovery",
    modelId: "qwen3:4b",
  };
  const tools = mockToolServiceLayer({
    execute: () => Effect.fail(new Error(errorText)),
    getTool: (name: string) =>
      Effect.succeed({ name, description: "test", parameters: name === CREATE ? CREATE_SCHEMA.parameters : UPDATE_SCHEMA.parameters }),
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
      yield* runPass(reactKernel, input, opts);
      const raw = yield* Ref.get(events);
      return raw.flatMap((e, i): TraceEvent[] => {
        const t = toTraceEvent(e, i);
        return t ? [t] : [];
      });
    }).pipe(Effect.provide(Layer.mergeAll(TestLLMServiceLayer(turns), tools, EventBusLive))),
  );
}

const badCall = () => call(CREATE, { pages: ["Crypto Market Trends Report"], parent: "root" });

const failedResults = (trace: readonly TraceEvent[]): string[] =>
  trace.flatMap((e) => (e.kind === "tool-call-end" && e.ok === false && typeof e.error === "string" ? [e.error] : []));

const f3Redirects = (trace: readonly TraceEvent[]) =>
  trace.flatMap((e) =>
    e.kind === "harness-signal-injected" &&
    (e.metadata as Record<string, unknown> | undefined)?.trigger === "repeated-identical-failure"
      ? [e]
      : [],
  );

describe("a validation failure shows the failing tool's parameter schema", () => {
  it("(a) the failed tool_result carries the tool's parameters, nested items included", async () => {
    const trace = await run(VALIDATION_ERROR, [badCall(), badCall(), { text: "I could not create the page." }]);
    const results = failedResults(trace);
    expect(results.length).toBeGreaterThanOrEqual(1);
    const first = results[0]!;
    expect(first).not.toContain("Review the expected parameters above");
    // Names, types, required markers.
    expect(first).toContain("pages (array, required)");
    expect(first).toContain("parent (object)");
    // Nested item shape: the element is an object whose `properties` is required.
    expect(first).toContain("properties: object, required");
    expect(first).toContain("content: string");
    // Enum values are part of the shape.
    expect(first).toContain("draft");
    // The path the server named (`pages.0`) gets its own subschema, first.
    expect(first).toContain("At pages.0 the tool expects: object {properties: object, required; content: string}.");
  });

  it("the rendered schema is bounded", () => {
    const many: ToolSchema = {
      name: "wide-tool",
      description: "",
      parameters: Array.from({ length: 80 }, (_, i) => ({
        name: `parameter_number_${i}`,
        type: "string",
        required: i % 2 === 0,
      })),
    };
    const text = formatToolParametersForRecovery(many);
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text.endsWith("…")).toBe(true);
  });

  it("a verbatim JSON Schema on the parameter (MCP registration) is rendered when present", () => {
    // Built as a variable, not a fresh literal: `jsonSchema` is a tools-package
    // field this test must not depend on at compile time.
    const parent = {
      name: "parent",
      type: "object",
      required: true,
      jsonSchema: {
        anyOf: [
          { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] },
          { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
        ],
      },
    };
    const text = formatToolParametersForRecovery({ name: CREATE, description: "", parameters: [parent] });
    expect(text).toContain("parent (object {page_id: string, required} | object {database_id: string, required}, required)");
  });

  it("without the tool's schema the hint stays generic (no invented parameters)", () => {
    expect(getRecoveryHint(CREATE, VALIDATION_ERROR)).toContain("Check argument format");
  });

  it("a non-validation error never gets the schema", () => {
    expect(getRecoveryHint(CREATE, "HTTP 500 internal server error", undefined, CREATE_SCHEMA)).not.toContain("pages (array");
  });
});

describe("the repeated-failure redirect keeps a validation failure on its own tool", () => {
  it("(b) two identical validation failures: retry the same tool with corrected arguments, no alternate", async () => {
    const trace = await run(VALIDATION_ERROR, [badCall(), badCall(), { text: "I could not create the page." }]);
    const redirects = f3Redirects(trace);
    expect(redirects.length).toBeGreaterThan(0);
    const r = redirects[0]!;
    expect(r.kind === "harness-signal-injected" ? r.contentPreview : "").not.toContain(UPDATE);
    expect(r.kind === "harness-signal-injected" ? r.contentPreview : "").toContain(`Retry ${CREATE} with corrected arguments`);
    expect(r.kind === "harness-signal-injected" ? r.targetPolicy : undefined).not.toBe("alternate-tool");
  });

  it("CONTROL: a non-validation failure keeps the alternate-tool redirect", async () => {
    const trace = await run("MCP tool notion-create-pages failed: upstream returned HTTP 502", [
      badCall(),
      badCall(),
      { text: "I could not create the page." },
    ]);
    const redirects = f3Redirects(trace);
    expect(redirects.length).toBeGreaterThan(0);
    const r = redirects[0]!;
    const preview = r.kind === "harness-signal-injected" ? r.contentPreview : "";
    expect(preview).toContain(SIBLING);
    expect(preview).not.toContain(UPDATE);
  });
});

describe("isArgumentValidationError classifies argument rejections only", () => {
  const rejected = [
    VALIDATION_ERROR,
    'Missing required parameter "path". Valid call: file-read({"path": "a.md"})',
    'Parameter "count" expected number, got string',
    'pages.0: Unrecognized key: "title"',
    "MCP error -32602: Invalid params",
  ];
  const other = [
    "HTTP 500 internal server error",
    "ECONNREFUSED 127.0.0.1:443",
    "Authentication required",
    "File read failed: ENOENT: no such file or directory",
    "Request timed out after 30000ms",
  ];
  for (const msg of rejected) it(`rejected: ${msg.slice(0, 50)}`, () => expect(isArgumentValidationError(msg)).toBe(true));
  for (const msg of other) it(`not rejected: ${msg.slice(0, 50)}`, () => expect(isArgumentValidationError(msg)).toBe(false));
});
