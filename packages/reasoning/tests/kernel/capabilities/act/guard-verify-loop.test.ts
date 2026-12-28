// Run: bun run repo test packages/reasoning/tests/kernel/capabilities/act/guard-verify-loop.test.ts
//
// The fix-and-verify loop on build tasks (owner observation 2026-12-05,
// qwen4 traces, read zero-token from ~/.reactive-agents/traces):
//
//   A. The repetition guard keyed a shell `command` by its first two tokens,
//      so every `cd /proj && <anything>` was ONE target. Run 01M944NA6E4K7SHCGR86P7MJV8
//      re-ran `npm run typecheck` after two file-edits and then
//      `npx tsc --noEmit && npm run build:client`; both were refused with
//      "Use final-answer if you already have what you need". Run
//      01M94MFFH1JD5776P8D9YW0XMR had `npx tsc --noEmit && npx vite build`
//      refused after three file-edits and finished with its verify rows open.
//      Now: a shell command's target is the whole command with a leading
//      `cd <dir> &&` / `cd <dir>;` stripped.
//   B. A shell/code execution call identical to one that ran BEFORE a later
//      file write (file-write / file-edit) is a verification re-run: it runs.
//      With no write in between it is still refused (or replayed).
//   C. When the guard does refuse an execution call, the refusal names the
//      alternative (a different command, or change a file then re-run) and
//      never points at final-answer. The leading count sentence keeps its shape.
//   D. The once-per-run completion nudge ("give your final answer now") is held
//      while the model's own todo rows are open, and fires as before for a
//      short question-answer run (conversation-assembly.ts).
import { describe, expect, it } from "bun:test";
import { Option } from "effect";
import type { ProviderAdapter } from "@reactive-agents/llm-provider";
import { NativeFCDriver, type ToolCallSpec } from "@reactive-agents/tools";
import { checkToolCall, defaultGuards, repetitionGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import { assembleConversation } from "../../../../src/kernel/capabilities/act/conversation-assembly.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../../../src/testing/kernel-fixtures.js";
import { initialKernelState, noopHooks, type KernelContext, type KernelInput, type KernelState } from "../../../../src/kernel/state/kernel-state.js";
import { appendEntries, type LedgerEntryInput } from "../../../../src/kernel/ledger/run-ledger.js";
import { CONTEXT_PROFILES } from "../../../../src/context/context-profile.js";
import type { ReasoningStep } from "../../../../src/types/index.js";

type Call = { readonly tool: string; readonly args: Record<string, unknown>; readonly ok?: boolean };

/** Ran calls in order: one action step and its observation each. */
function ran(calls: readonly Call[]): KernelState {
  const steps: ReasoningStep[] = [];
  calls.forEach((c, i) => {
    const id = `c${i + 1}`;
    const ok = c.ok !== false;
    steps.push(makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolCall: { id, name: c.tool, arguments: c.args } }));
    steps.push(makeStep("observation", ok ? `out-${i + 1}` : `error-${i + 1}`, { toolCallId: id, observationResult: makeObservationResult(c.tool, ok, ok ? `out-${i + 1}` : `error-${i + 1}`) }));
  });
  return makeKernelState({ steps, iteration: calls.length, llmCalls: calls.length });
}

const TOOLS = ["shell-execute", "code-execute", "file-read", "file-edit", "file-write", "grep"].map((name) => ({
  name,
  description: name,
  parameters: [],
}));
const input: KernelInput = makeKernelInput({ task: "Check over the application and ensure it is completed and ready to test.", availableToolSchemas: TOOLS, allToolSchemas: TOOLS, maxIterations: 40 });

const sh = (command: string, ok = true): Call => ({ tool: "shell-execute", args: { command }, ok });
const edit = (path: string, oldText: string): Call => ({ tool: "file-edit", args: { path, oldText, newText: `${oldText}!` } });
const call = (c: Call): ToolCallSpec => ({ id: "next", name: c.tool, arguments: c.args });

// ─── Run 01M944NA6E4K7SHCGR86P7MJV8 (nebula-forge) ──────────────────────────
const D = "/home/u/Test/nebula-forge";
const TYPECHECK = sh(`cd ${D} && npm run typecheck 2>&1 | tail -20`);
const NEBULA_BEFORE_REFUSAL: Call[] = [
  TYPECHECK,
  sh(`cd ${D} && ls node_modules/three/examples/jsm/controls/ 2>/dev/null | head; node -e "console.log(1)"`),
  sh(`cd ${D} && node -e "const p=require('three/package.json'); console.log(JSON.stringify(p.exports,null,2))" | head -30`),
  sh(`cd ${D} && node -e "const fs=require('fs'); console.log(fs.readFileSync('node_modules/@types/three/package.json','utf8'))" | head -40`),
  edit(`${D}/src/client/galaxy.ts`, "import { OrbitControls }"),
  edit(`${D}/src/client/main.ts`, "const forgeBtn"),
  { tool: "grep", args: { pattern: "dispose", path: "nebula-forge/src/client/galaxy.ts" }, ok: false },
  { tool: "grep", args: { pattern: "dispose", path: "nebula-forge/src/client", glob: "galaxy.ts" } },
];

// ─── Run 01M94MFFH1JD5776P8D9YW0XMR (Test, three.js app) ─────────────────────
const T = "/home/u/Test";
const SOLAR_BEFORE_REFUSAL: Call[] = [
  sh("node --version && npm --version && ls -la && pwd"),
  { tool: "file-write", args: { path: `${T}/package.json`, content: "{}" } },
  sh(`cd ${T} && npm install --no-audit --no-fund 2>&1 | tail -5`),
  sh(`cd ${T} && npx tsc --noEmit 2>&1 | head -30`),
  sh(`cd ${T} && ls node_modules/reactive-agents/dist 2>/dev/null | head`),
];
const SOLAR_GREP = sh(`cd ${T} && grep -n "create" node_modules/reactive-agents/dist/index.d.ts | head -10`);
const SOLAR_BUILD = sh(`cd ${T} && npx tsc --noEmit 2>&1 | head -10 && npx vite build 2>&1 | tail -8`);

describe("A: a shell command's target is the whole command, not its first two tokens", () => {
  it("01M944NA: `npx tsc --noEmit && npm run build:client` after edits runs (distinct from the earlier cd-prefixed commands)", () => {
    const state = ran([...NEBULA_BEFORE_REFUSAL, TYPECHECK, edit(`${D}/src/client/galaxy.ts`, "  private tick(): void {")]);
    const next = sh(`cd ${D} && npx tsc --noEmit && echo TYPECHECK_OK && npm run build:client 2>&1 | tail -12`);
    expect(checkToolCall(defaultGuards)(call(next), state, input).pass).toBe(true);
  });

  it("01M94MFF: a distinct grep command sharing the `cd <dir> &&` prefix runs", () => {
    expect(checkToolCall(defaultGuards)(call(SOLAR_GREP), ran(SOLAR_BEFORE_REFUSAL), input).pass).toBe(true);
  });

  it("01M94MFF: `npx tsc --noEmit && npx vite build` after three file-edits runs", () => {
    const state = ran([
      ...SOLAR_BEFORE_REFUSAL,
      SOLAR_GREP,
      edit(`${T}/src/agent.ts`, "export class PlanetAgent"),
      edit(`${T}/src/agent.ts`, "if (this.agent"),
      edit(`${T}/src/main.ts`, "const canvas"),
    ]);
    expect(checkToolCall(defaultGuards)(call(SOLAR_BUILD), state, input).pass).toBe(true);
  });

  it("distinct CLI commands (gws-cli `keep notes get y` after `get x`) are never blocked, while exact repeats are", () => {
    const cli = (command: string): Call => ({ tool: "gws-cli", args: { command } });
    const state = ran([cli("keep notes list"), cli("keep notes get x")]);
    expect(repetitionGuard(call(cli("keep notes get y")), state, input).pass).toBe(true);
    expect(repetitionGuard(call(cli("keep notes get x")), state, input).pass).toBe(false);
  });
});

describe("B: an identical execution call after a file write is a verification re-run", () => {
  it("01M944NA: the identical `npm run typecheck` after two file-edits runs", () => {
    expect(checkToolCall(defaultGuards)(call(TYPECHECK), ran(NEBULA_BEFORE_REFUSAL), input).pass).toBe(true);
  });

  it("a check that failed twice, with an edit after each failure, runs a third time", () => {
    const check = sh(`cd ${D} && npx tsc --noEmit`, false);
    const state = ran([check, edit("a.ts", "x"), check, edit("a.ts", "y")]);
    expect(repetitionGuard(call(sh(`cd ${D} && npx tsc --noEmit`)), state, input).pass).toBe(true);
  });

  it("still refuses a check that failed twice with no write in between", () => {
    const check = sh(`cd ${D} && npx tsc --noEmit`, false);
    const state = ran([check, check]);
    expect(repetitionGuard(call(sh(`cd ${D} && npx tsc --noEmit`)), state, input).pass).toBe(false);
  });

  it("still answers an identical re-run with no change since with the cached result (duplicate guard)", () => {
    const state = ran(NEBULA_BEFORE_REFUSAL.slice(0, 4));
    const out = checkToolCall(defaultGuards)(call(NEBULA_BEFORE_REFUSAL[3]!), state, input);
    expect(out.pass).toBe(false);
    if (!out.pass) expect(out.observation).toContain("Already done");
  });

  it("still refuses an identical command re-run after only other shell commands (no file write)", () => {
    const state = ran([...NEBULA_BEFORE_REFUSAL.slice(0, 4), sh(`cd ${D} && npm ls three`)]);
    expect(repetitionGuard(call(TYPECHECK), state, input).pass).toBe(false);
  });
});

describe("C: an execution refusal names the alternative, never final-answer", () => {
  it("keeps the count sentence and does not push final-answer", () => {
    const state = ran([...NEBULA_BEFORE_REFUSAL.slice(0, 4), sh(`cd ${D} && npm ls three`)]);
    const out = repetitionGuard(call(TYPECHECK), state, input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation.startsWith("⚠️ You have already called shell-execute 5 times.")).toBe(true);
    expect(out.observation).not.toContain("final-answer");
    expect(out.observation).toContain("Run a different command");
  });
});

// ─── E: no stale replay after a write (run 01M94N20KBZXPEPF9SWPAXRF0A) ───────
const A = `${T}/src/agent.ts`;
const read = (path: string, extra: Record<string, unknown> = {}, ok = true): Call => ({ tool: "file-read", args: { path, ...extra }, ok });
const grep = (pattern: string, path: string): Call => ({ tool: "grep", args: { pattern, path } });
/** Iterations 0-5 of 01M94N20: reads and greps, agent.ts read twice, no write yet. */
const AGENT_READS: Call[] = [
  { tool: "list-directory", args: { path: T } },
  grep("process\\.env", `${T}/src`),
  read(A),
  read(`${T}/vite.config.ts`, {}, false),
  read(`${T}/package.json`),
  read(`${T}/tsconfig.json`),
  read(`${T}/src/main.ts`),
  read(`${T}/index.html`),
  grep("process\\.env", `${T}/node_modules/reactive-agents`),
  read(A, { encoding: "utf-8" }),
  grep("process", `${T}/node_modules/reactive-agents`),
];

describe("E: an identical read after a workspace write runs fresh, never a stale replay", () => {
  it("01M94N20 iteration 8: re-reading agent.ts after a successful file-edit (iteration 6) runs", () => {
    const state = ran([
      ...AGENT_READS,
      grep("process", `${T}/src`),
      edit(A, "return Boolean(process.env.ANTHROPIC_API_KEY"),
      { tool: "file-edit", args: { path: A, oldText: "if (process.env.ANTHROPIC_API_KEY)", newText: "x" }, ok: false },
    ]);
    expect(checkToolCall(defaultGuards)(call(read(A)), state, input).pass).toBe(true);
    expect(repetitionGuard(call(read(A)), state, input).pass).toBe(true);
  });

  it("with no write since, the identical read is answered with the cached result, not refused empty", () => {
    const state = ran([...AGENT_READS, grep("process", `${T}/src`)]);
    const out = repetitionGuard(call(read(A)), state, input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation.startsWith("out-3 [Already done")).toBe(true);
  });
});

// ─── D: completion nudge ─────────────────────────────────────────────────────

const context = (task: string): KernelContext => ({
  input: { task, availableToolSchemas: [] },
  profile: CONTEXT_PROFILES.local,
  compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
  toolService: Option.none(),
  hooks: noopHooks,
  toolCallingDriver: new NativeFCDriver(),
  memoryService: Option.none(),
});
const adapter: ProviderAdapter = {};

const todoAdd = (items: { id: string; title: string }[]): LedgerEntryInput => ({
  kind: "checklist-item",
  iteration: 0,
  change: { op: "add", items },
  toolCallId: "todo-0",
});
const todoMark = (id: string, status: "pending" | "in_progress" | "completed"): LedgerEntryInput => ({
  kind: "checklist-item",
  iteration: 0,
  change: { op: "status", id, status },
  toolCallId: `todo-mark-${id}`,
});

function firstToolRound(task: string, ledger: readonly LedgerEntryInput[]) {
  const state = {
    ...initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 64 }),
    messages: [{ role: "user" as const, content: task }],
    ...(ledger.length > 0 ? { ledger: appendEntries(undefined, [...ledger]) } : {}),
  };
  const out = "=== runtimes ===\nnode /usr/bin/node";
  const allSteps = [
    makeStep("action", "[ACT] shell-execute", { toolCall: { id: "tc1", name: "shell-execute", arguments: { command: "command -v node" } } }),
    makeStep("observation", out, { toolCallId: "tc1", observationResult: makeObservationResult("shell-execute", true, out) }),
  ];
  return assembleConversation({
    state,
    context: context(task),
    adapter,
    allSteps,
    normalizedPendingCalls: [{ id: "tc1", name: "shell-execute", arguments: { command: "command -v node" } }],
    newToolsUsed: new Set(["shell-execute"]),
    sharedScratchpad: new Map(),
  });
}

const ROWS = [
  { id: "1", title: "Add WebGL capability probe + graceful fallback in main.ts" },
  { id: "2", title: "Add context-creation-error handling in galaxy.ts" },
  { id: "3", title: "Check node toolchain" },
  { id: "4", title: "Verify build/typecheck passes" },
];

describe("D: the completion nudge waits while the model's own todo rows are open", () => {
  it("01M93JJ shape: open todo rows after the first tool round, no 'give your final answer' nudge", () => {
    const r = firstToolRound("What capabilities are holding you back?", [todoAdd(ROWS), todoMark("3", "completed")]);
    expect(r.completionNudgeSent).toBe(false);
    expect(r.actReminder ?? "").not.toContain("final answer");
  });

  it("all todo rows closed: the nudge fires as before", () => {
    const r = firstToolRound("Whats the node version?", [todoAdd(ROWS), ...ROWS.map((row) => todoMark(row.id, "completed"))]);
    expect(r.completionNudgeSent).toBe(true);
    expect(r.actReminder).toContain("give your final answer now");
  });

  it("short Q&A run with no todo rows: the nudge fires as today", () => {
    const r = firstToolRound("Whats the node version?", []);
    expect(r.completionNudgeSent).toBe(true);
    expect(r.actReminder).toContain("You have tool results above");
  });
});
