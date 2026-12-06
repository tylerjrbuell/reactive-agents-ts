// Run: bun run repo test packages/reasoning/tests/kernel/capabilities/act/workspace-write-epoch.test.ts
//
// The workspace-write epoch (act/workspace-writes.ts `isWorkspaceWrite`): a
// successful write makes an earlier read result stale, for every reader of it.
//
//   (a) The guards counted only the four built-in workspace tools as writes. In
//       run 01M8SF6K3FATMX9BBB2458VCJ7 (iterations 9-12) a successful MCP
//       notion-update-page did not end the epoch, so duplicate_guard replayed
//       the pre-update notion-fetch twice. Now any tool DECLARED to write (its
//       schema's `effect: "write"` / `mutatesExternalState`) counts; never its
//       name or server. An undeclared tool still does not.
//   (b) gather-dedup (assembly/gather-dedup.ts) pointed the model at the
//       pre-edit result of a re-read after a successful file-edit (qwen4 run
//       01M94N20KBZXPEPF9SWPAXRF0A, iteration 8). Its index now restarts after a
//       write, by the same rule.
import { describe, expect, it } from "bun:test";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { checkToolCall, defaultGuards, duplicateGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import { isWorkspaceWrite } from "../../../../src/kernel/capabilities/act/workspace-writes.js";
import { detectDuplicateGathers } from "../../../../src/assembly/gather-dedup.js";
import { appendEntries, type LedgerEntryInput } from "../../../../src/kernel/ledger/run-ledger.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelState } from "../../../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];
type Call = { readonly tool: string; readonly args: Record<string, unknown>; readonly out: string };

function ran(calls: readonly Call[]): KernelState {
  const steps: ReasoningStep[] = [];
  calls.forEach((c, i) => {
    const id = `c${i + 1}`;
    steps.push(makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolCall: { id, name: c.tool, arguments: c.args } }));
    steps.push(makeStep("observation", c.out, { toolCallId: id, observationResult: makeObservationResult(c.tool, true, c.out) }));
  });
  return makeKernelState({ steps, iteration: calls.length, llmCalls: calls.length });
}

const FETCH = "notion/notion-fetch";
const UPDATE = "notion/notion-update-page";
const PAGE = { id: "https://app.notion.com/p/429e3737388481518c3ef8346c2f54db?pvs=204" };
const fetchSchema: Schema = { name: FETCH, description: "fetch a page", parameters: [], effect: "read" };
const updateDeclared: Schema = { name: UPDATE, description: "update a page", parameters: [], effect: "write" };
const updateUndeclared: Schema = { name: UPDATE, description: "update a page", parameters: [] };
const inputWith = (schemas: readonly Schema[]): KernelInput =>
  makeKernelInput({ task: "Update the crypto report page with today's prices.", availableToolSchemas: [...schemas], allToolSchemas: [...schemas] });

/** 01M8SF6K iterations 8-10: fetch the page, then two successful updates. */
const FETCHED_THEN_UPDATED: Call[] = [
  { tool: FETCH, args: PAGE, out: "Crypto Market Report | Current price (USD) | $58,100 |" },
  { tool: UPDATE, args: { command: "update_content", page_id: "429e3737", new_str: "$60,849" }, out: "Updated." },
  { tool: UPDATE, args: { command: "update_content", page_id: "429e3737", new_str: "$59,300" }, out: "Updated." },
];
const refetch: ToolCallSpec = { id: "next", name: FETCH, arguments: PAGE };

describe("(a) a declared MCP write ends the epoch for the guards", () => {
  it("01M8SF6K iteration 11: the identical notion-fetch after a successful declared update runs fresh", () => {
    const input = inputWith([fetchSchema, updateDeclared]);
    expect(duplicateGuard(refetch, ran(FETCHED_THEN_UPDATED), input).pass).toBe(true);
    expect(checkToolCall(defaultGuards)(refetch, ran(FETCHED_THEN_UPDATED), input).pass).toBe(true);
  });

  it("a tool not declared to write does not end the epoch: the identical fetch is replayed", () => {
    const out = duplicateGuard(refetch, ran(FETCHED_THEN_UPDATED), inputWith([fetchSchema, updateUndeclared]));
    expect(out.pass).toBe(false);
    if (!out.pass) expect(out.observation).toContain("Already done");
  });

  it("the rule reads the schema, never the name", () => {
    expect(isWorkspaceWrite(inputWith([updateDeclared]), UPDATE)).toBe(true);
    expect(isWorkspaceWrite(inputWith([updateUndeclared]), UPDATE)).toBe(false);
    expect(isWorkspaceWrite(undefined, "file-edit")).toBe(true);
    expect(isWorkspaceWrite(undefined, FETCH)).toBe(false);
  });
});

// ─── (b) gather-dedup ────────────────────────────────────────────────────────
const A = "/home/u/Test/src/agent.ts";
let n = 0;
const result = (toolName: string, args: Record<string, unknown>, storedKey?: string): LedgerEntryInput[] => {
  const toolCallId = `t${++n}`;
  return [
    { kind: "tool-invocation", iteration: n, toolName, args, toolCallId },
    { kind: "tool-result", iteration: n, toolName, toolCallId, success: true, preview: "...", ...(storedKey ? { storedKey } : {}) },
  ];
};

describe("(b) gather-dedup restarts its index after a successful write", () => {
  it("01M94N20 iteration 8: re-reading agent.ts after a successful file-edit is not flagged as a duplicate", () => {
    const ledger = appendEntries(undefined, [
      ...result("file-read", { path: A }, "_tool_result_1"),
      ...result("file-edit", { path: A, oldText: "process.env", newText: "env(" }),
    ]);
    expect(detectDuplicateGathers(ledger, [{ toolName: "file-read", args: { path: A } }])).toEqual([]);
  });

  it("with no write since, the re-read is still flagged with its prior ref", () => {
    const ledger = appendEntries(undefined, [
      ...result("file-read", { path: A }, "_tool_result_1"),
      ...result("grep", { pattern: "process", path: "/home/u/Test/src" }),
    ]);
    const dups = detectDuplicateGathers(ledger, [{ toolName: "file-read", args: { path: A } }]);
    expect(dups).toHaveLength(1);
    expect(dups[0]!.priorRef).toBe("_tool_result_1");
  });

  it("a read after the write is the new prior result", () => {
    const ledger = appendEntries(undefined, [
      ...result("file-read", { path: A }, "_tool_result_1"),
      ...result("file-edit", { path: A, oldText: "a", newText: "b" }),
      ...result("file-read", { path: A }, "_tool_result_3"),
    ]);
    expect(detectDuplicateGathers(ledger, [{ toolName: "file-read", args: { path: A } }])[0]?.priorRef).toBe("_tool_result_3");
  });

  it("a declared MCP write ends the epoch when the run's classifier is passed (act.ts passes it)", () => {
    const ledger = appendEntries(undefined, [...result("notion-fetch", PAGE), ...result("notion-update-page", { page_id: "p" })]);
    const input = inputWith([{ ...fetchSchema, name: "notion-fetch" }, { ...updateDeclared, name: "notion-update-page" }]);
    expect(detectDuplicateGathers(ledger, [{ toolName: "notion-fetch", args: PAGE }], (name) => isWorkspaceWrite(input, name))).toEqual([]);
  });
});
