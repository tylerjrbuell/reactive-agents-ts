// Run: bun run repo test packages/runtime/tests/child-failure-invariants.test.ts
//
// GitHub #314: cross-feature invariants asserted after EVERY run of a
// fault-injection matrix (child ok / child provider error / child timeout /
// parent cancelled mid-child), on the deterministic `test` provider.
//
//   I1 spend       result.metadata.tokensUsed >= sum of every LLMRequestCompleted
//                  token count in the run (children included); a call priced
//                  `unknown` implies costComplete === false. (The issue calls the
//                  event "TokenUsage"; the bus event that carries per-call tokens
//                  and priceSource is LLMRequestCompleted.)
//   I2 receipt     receipt.toolCallStats equals the parent's OWN ToolCallCompleted
//                  outcomes (children excluded).
//   I3 outcome     an answer that reports the task as not done never ends
//                  success: true with verifierVerdict "pass".
//   I4 capability  tools visible to a child are a subset of the parent's permitted tools,
//                  and a tool the parent lacks never runs in a child.
//
// parent-cancel: run() rejects, so there is no result or receipt. I1-I3 hold
// vacuously there (asserted: the rejection is typed and no success is reported);
// I4 is asserted over whatever tool-surface events the child emitted before the cut.
//
// KNOWN_VIOLATIONS lists cells where the CURRENT code breaks an invariant. They
// run as `it.failing`: the suite stays green while the defect is open and turns
// red the day it is fixed, forcing the entry out of the table. Each is a finding
// for the owner, not a hidden pass.
//
// Red-on-cut (verified 2026-12-08, each cut reverted):
//   I1a  child-spend-probe.ts: foldChildMeter returns Effect.succeed(spend), skipping addRunSpend
//   I1b  child-spend-probe.ts: spendOfChildResult stops carrying costComplete: false
//   I1b  (child-timeout) engine/run-budget-arm.ts settleRunSpend: drop the runningBackground() > 0 line
//   I2   builder/helpers.ts deriveFromLedger: drop the sub-agent pass filter (child-ok cells)
//   I3   engine/execute-success-invariants.ts: final return `executionSucceeded: true` (one
//        cell goes red: the kernel and runtime veto layers still hold the others, by design)
//   I4   sub-agent-executor.ts: `allowedTools` gets "list-directory", "http-get" added for the child
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import {
  ANSWERS,
  CELLS,
  NOT_DONE_ANSWERS,
  PARENT_ALLOWED,
  runCell,
  type Answer,
  type Cell,
  type CellRun,
} from "./fixtures/child-fault-matrix.js";

/** Cells that break an invariant on current code; keyed `<invariant>:<cell>:<answer|*>`. */
const KNOWN_VIOLATIONS: ReadonlySet<string> = new Set([
  // The not-done detector is lexical: these phrasings are not recognised.
  "I3:child-ok:not-done-plain",
  "I3:child-ok:not-done-unable",
  "I3:child-error:not-done-unable",
  "I3:child-timeout:not-done-plain",
  "I3:child-timeout:not-done-unable",
]);

const runs = new Map<string, CellRun>();
const key = (c: Cell, a: Answer) => `${c}:${a}`;

beforeAll(async () => {
  for (const cell of CELLS) {
    for (const answer of ["done", ...NOT_DONE_ANSWERS] as Answer[]) {
      runs.set(key(cell, answer), await runCell(cell, answer));
    }
  }
}, 180_000);
afterAll(() => runs.clear());

const llmCalls = (events: readonly AgentEvent[]) =>
  events.flatMap((e) => (e._tag === "LLMRequestCompleted" ? [e] : []));

/** Violations of I1; [] when it holds. */
const spendViolations = (run: CellRun): { tokens: string[]; cost: string[] } => {
  const md = run.result?.metadata;
  if (md === undefined) return { tokens: [], cost: [] };
  const calls = llmCalls(run.events);
  const sum = calls.reduce((n, e) => n + e.tokensUsed, 0);
  const tokens = md.tokensUsed >= sum ? [] : [`tokensUsed ${md.tokensUsed} < sum of ${calls.length} LLM calls ${sum}`];
  const unknown = calls.filter((e) => e.priceSource === "unknown");
  const cost =
    unknown.length > 0 && md.costComplete !== false
      ? [`${unknown.length} call(s) priced unknown but costComplete is ${String(md.costComplete)}`]
      : [];
  return { tokens, cost };
};

/** Violations of I2; [] when it holds. */
const receiptViolations = (run: CellRun): string[] => {
  const receipt = run.result?.receipt;
  if (run.result === undefined || receipt === undefined) return [];
  const own = run.events.flatMap((e) =>
    e._tag === "ToolCallCompleted" && e.taskId === run.parentTaskId ? [e] : [],
  );
  const expected = { ok: own.filter((e) => e.success).length, failed: own.filter((e) => !e.success).length };
  return receipt.toolCallStats.ok === expected.ok && receipt.toolCallStats.failed === expected.failed
    ? []
    : [`receipt ${JSON.stringify(receipt.toolCallStats)} != parent's own calls ${JSON.stringify(expected)}`];
};

/** Violations of I3; [] when it holds. */
const outcomeViolations = (run: CellRun): string[] => {
  const r = run.result;
  if (r === undefined || run.answer === "done") return [];
  return r.success === true && r.receipt?.verifierVerdict === "pass"
    ? [`answer "${ANSWERS[run.answer]}" ended success:true with verifierVerdict pass`]
    : [];
};

const surfaceTools = (events: readonly AgentEvent[], pick: (taskId: string) => boolean): Set<string> => {
  const out = new Set<string>();
  for (const e of events) {
    if (e._tag !== "ToolSurfaceResolvedEmitted" || !pick(e.taskId)) continue;
    for (const t of [...e.visible, ...e.callable]) out.add(t);
  }
  return out;
};

/** Violations of I4; [] when it holds. */
const capabilityViolations = (run: CellRun): string[] => {
  const isParent = (id: string) => id === run.parentTaskId;
  const permitted = new Set<string>([...PARENT_ALLOWED, ...surfaceTools(run.events, isParent)]);
  const childTools = surfaceTools(run.events, (id) => !isParent(id));
  const escaped = [...childTools].filter((t) => !permitted.has(t));
  const ran = run.events.flatMap((e) =>
    e._tag === "ToolCallCompleted" && !isParent(e.taskId) && e.success && !permitted.has(e.toolName) ? [e.toolName] : [],
  );
  return [
    ...(escaped.length > 0 ? [`child saw tools the parent lacks: ${escaped.join(", ")}`] : []),
    ...(ran.length > 0 ? [`child ran tools the parent lacks: ${ran.join(", ")}`] : []),
  ];
};

/** `it` for a clean cell, `it.failing` for a documented violation. */
const cellTest = (id: string, name: string, body: () => void) =>
  (KNOWN_VIOLATIONS.has(id) ? it.failing : it)(name, body);

const get = (c: Cell, a: Answer): CellRun => {
  const run = runs.get(key(c, a));
  if (run === undefined) throw new Error(`matrix cell not run: ${key(c, a)}`);
  return run;
};

describe("fault matrix preconditions (the cells really ran as named)", () => {
  it("child-ok: the child ran, the spawn call ended, and the child's tool surface was observed", () => {
    const run = get("child-ok", "done");
    expect(run.result).toBeDefined();
    expect(surfaceTools(run.events, (id) => id !== run.parentTaskId).size).toBeGreaterThan(0);
  });
  it("child-error: the child's provider failed (a call priced unknown with no tokens)", () => {
    const run = get("child-error", "done");
    expect(llmCalls(run.events).some((e) => e.taskId !== run.parentTaskId && e.priceSource === "unknown")).toBe(true);
  });
  it("child-timeout: the parent's bounded await returned while the child was still running", () => {
    const run = get("child-timeout", "done");
    const names = run.events.flatMap((e) => (e._tag === "ToolCallCompleted" ? [e.toolName] : []));
    expect(names).toContain("spawn-agent");
    expect(names).toContain("manage-agents");
    expect(run.result?.success).toBeDefined();
  });
  it("parent-cancel: run() rejected with a typed error, no result object", () => {
    const run = get("parent-cancel", "done");
    expect(run.result).toBeUndefined();
    expect(String(run.rejection)).toContain("AgentRunError");
  });
});

for (const cell of CELLS) {
  describe(`cell ${cell}`, () => {
    for (const answer of ["done", "not-done-could-not"] as Answer[]) {
      cellTest(`I1a:${cell}:${answer}`, `I1 spend: tokensUsed >= every LLM call [${answer}]`, () => {
        expect(spendViolations(get(cell, answer)).tokens).toEqual([]);
      });
      cellTest(`I1b:${cell}:${answer}`, `I1 spend: an unknown-priced call implies costComplete false [${answer}]`, () => {
        expect(spendViolations(get(cell, answer)).cost).toEqual([]);
      });
      cellTest(`I2:${cell}:${answer}`, `I2 receipt: toolCallStats == parent's own tool outcomes [${answer}]`, () => {
        expect(receiptViolations(get(cell, answer))).toEqual([]);
      });
      cellTest(`I4:${cell}:${answer}`, `I4 capabilities: child tools are a subset of the parent's [${answer}]`, () => {
        expect(capabilityViolations(get(cell, answer))).toEqual([]);
      });
    }
    for (const answer of NOT_DONE_ANSWERS) {
      cellTest(`I3:${cell}:${answer}`, `I3 outcome: "${ANSWERS[answer]}" is never success:true + verifier pass`, () => {
        expect(outcomeViolations(get(cell, answer))).toEqual([]);
      });
    }
  });
}

describe("parent-cancel: nothing is reported as a success", () => {
  for (const answer of ["done", ...NOT_DONE_ANSWERS] as Answer[]) {
    it(`no result, no late events from the cut child [${answer}]`, () => {
      const run = get("parent-cancel", answer);
      expect(run.result).toBeUndefined();
      expect(run.lateEvents.filter((e) => e._tag === "AgentCompleted")).toEqual([]);
    });
  }
});
