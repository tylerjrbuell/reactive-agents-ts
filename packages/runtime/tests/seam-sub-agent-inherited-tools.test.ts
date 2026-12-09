// Run: bun test packages/runtime/tests/seam-sub-agent-inherited-tools.test.ts --timeout 30000
//
// Seam pin: a `spawn-agent` child spawned WITHOUT `tools` inherits the parent's
// tool surface, as the spawn tool's schema promises ("Default: all parent tools").
//
// Coverage map OPEN #6 (2026-12-01): runs 01M7TDTVQ1 / 01M7TDWKV9 (gemini-2.5-flash,
// parent 01M7TDTJ9D) spawned a docs warden with `{ task, name }` only. The parent
// could use file-read / list-directory / grep / shell-execute; the child's
// tool-surface-resolved was `visible: ["activate-skill"]` and it abstained.
// Red-on-cut: in sub-agent-executor.ts / sub-agent-tool-surface.ts pass `allowedTools: subAllowed` (drop
// `childAllowed`) or stop proxying `parentOwnToolDefs`, and the integration cases
// fail (the child's call never reaches the parent tool / the built-in is filtered).
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as toolsMod from "@reactive-agents/tools";
import type { ToolDefinition } from "@reactive-agents/tools";
import {
  inheritableParentTools,
  inheritedBuiltinNames,
  inheritedChildAllowedTools,
} from "../src/builder/build-effect/sub-agent-inherited-tools.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import type { ParentToolSurface } from "../src/builder/build-effect/sub-agent-inherited-tools.js";
import type { TestTurn } from "@reactive-agents/llm-provider";

const def = (name: string, source: ToolDefinition["source"] = "function"): ToolDefinition => ({
  name,
  source,
  description: `${name} tool`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
});

// The recorded parent surface (Cortex, 01M7TDTJ9D): allowedNames from run-started.
const CORTEX_ALLOWED = [
  "context-status", "file-read", "final-answer", "grep", "list-directory",
  "recall", "shell-execute", "spawn-agent", "task-complete", "todo",
];

describe("inherited tool surface (pure)", () => {
  it("built-ins: the parent allowlist when set, else the builtins opt-in", () => {
    expect([...inheritedBuiltinNames({ allowedTools: CORTEX_ALLOWED })].sort()).toEqual(
      ["file-read", "grep", "list-directory"],
    );
    expect([...inheritedBuiltinNames({ builtins: "read" })].sort()).toEqual(
      ["file-read", "grep", "list-directory"],
    );
    expect(inheritedBuiltinNames({})).toEqual([]);
    // The allowlist is a hard restriction: an opted-in built-in it omits stays out.
    expect(inheritedBuiltinNames({ allowedTools: ["grep"], builtins: true })).toEqual(["grep"]);
  });

  it("parent own tools: permitted, never meta / delegation / ask-user / built-in / MCP", () => {
    const listed = [
      def("shell-execute", "builtin"), def("file-read", "builtin"), def("spawn-agent"),
      def("final-answer"), def("request_user_input"), def("helper-agent"),
      def("umami/get_stats", "mcp"), def("my-tool"),
    ];
    const surface: ParentToolSurface = { agentToolNames: ["helper-agent"] };
    expect(inheritableParentTools(listed, surface).map((d) => d.name)).toEqual(["shell-execute", "my-tool"]);
    expect(
      inheritableParentTools(listed, { ...surface, allowedTools: ["shell-execute"] }).map((d) => d.name),
    ).toEqual(["shell-execute"]);
  });

  it("allowlist: unchanged when nothing is inherited; keeps the MCP tools otherwise", () => {
    expect(inheritedChildAllowedTools({ scoped: undefined, mcpNames: ["m/a"], inherited: [] })).toBeUndefined();
    expect(inheritedChildAllowedTools({ scoped: undefined, mcpNames: ["m/a"], inherited: ["grep"] })).toEqual(["m/a", "grep"]);
    expect(inheritedChildAllowedTools({ scoped: ["m/b"], mcpNames: ["m/a", "m/b"], inherited: ["grep"] })).toEqual(["m/b", "grep"]);
  });
});

// ── Integration: the real buildSubAgentTask with a Cortex-shaped parent ────────

const makeParent = () => {
  const calls: string[] = [];
  const service: ParentToolService = {
    listTools: () =>
      Effect.succeed([
        def("file-read", "builtin"), def("grep", "builtin"), def("list-directory", "builtin"),
        def("shell-execute", "builtin"), def("spawn-agent"), def("final-answer"), def("todo"),
      ]),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return { success: true, result: "docs: up to date", toolName: p.toolName, executionTimeMs: 0 };
      }),
  };
  return { calls, service };
};

const deps = (service: ParentToolService, scenario: TestTurn[], surface: ParentToolSurface): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 4,
  getParentToolService: () => service,
  mcpServers: [],
  parentToolSurface: surface,
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: scenario,
  parentAgentId: "parent-agent",
  getParentContext: () => undefined,
  toolsMod,
});

const shellScenario: TestTurn[] = [
  { match: "INHERITCHILD", toolCall: { name: "shell-execute", args: { command: "bun run docs:sync:check" } } },
  { text: "Docs are up to date." },
];

describe("buildSubAgentTask: a child spawned without tools inherits the parent's", () => {
  it("reaches the parent's shell-execute through the proxy", async () => {
    const { calls, service } = makeParent();
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden" },
        deps(service, shellScenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(calls).toEqual(["shell-execute"]);
    expect(res.delegatedToolsUsed).toContain("shell-execute");
  }, 30000);

  it("can call an inherited built-in (file-read) the parent permits", async () => {
    const { calls, service } = makeParent();
    const scenario: TestTurn[] = [
      { match: "READCHILD", toolCall: { name: "file-read", args: { path: import.meta.path } } },
      { text: "Read it." },
    ];
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "READCHILD read the test file", name: "reader" },
        deps(service, scenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(res.delegatedToolsUsed).toContain("file-read");
    expect(calls).toEqual([]); // the built-in runs in the child, not via the parent
  }, 30000);

  it("an explicit tools list still narrows: no shell for a file-read-only child", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden", tools: ["file-read"] },
        deps(service, shellScenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(calls).toEqual([]);
  }, 30000);

  it("a parent allowlist without shell-execute does not hand the child a shell", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden" },
        deps(service, shellScenario, { allowedTools: ["file-read", "spawn-agent"] }),
      ),
    );
    expect(calls).toEqual([]);
  }, 30000);
});
