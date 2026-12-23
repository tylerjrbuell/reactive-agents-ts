import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { extractApprovalJudgments } from "../src/lib/approval-judgments.js";
import { foldDebrief } from "../src/debrief/build.js";
import { renderDebrief } from "../src/debrief/renderer.js";
import { formatEventLine } from "../src/commands/replay.js";

const runId = "run-approval-test";

const ledger = (entries: Record<string, unknown>[], iter = 2, seq = 5): TraceEvent => ({
  kind: "ledger-entry",
  runId,
  iter,
  seq,
  timestamp: 1000 + seq,
  entries,
});

const system1 = {
  kind: "approval-judged",
  seq: 1,
  iteration: 3,
  toolName: "file-write",
  effect: "write",
  tier: "system1",
  model: "qwen3:4b",
  decision: "approve",
  confidence: 0.91,
  rationale: "Writes inside the workspace; matches the user's request.",
  latencyMs: 420,
};

const redline = {
  kind: "approval-judged",
  seq: 2,
  iteration: 4,
  toolName: "shell-execute",
  effect: "destructive",
  tier: "redline",
  decision: "deny",
  rationale: "rm -rf matches the red-line floor.",
  latencyMs: 1,
};

const startEvent: TraceEvent = {
  kind: "run-started",
  runId,
  iter: -1,
  seq: 0,
  timestamp: 1000,
  task: "clean up",
  model: "test",
  provider: "test",
  config: {},
};

// Assertions compare plain text; force NO_COLOR so a TTY stdout cannot inject ANSI.
let originalNoColor: string | undefined;
beforeEach(() => {
  originalNoColor = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
});
afterEach(() => {
  if (originalNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = originalNoColor;
});

describe("extractApprovalJudgments", () => {
  it("extracts system1 and redline entries with optional fields", () => {
    const out = extractApprovalJudgments([ledger([system1, redline])]);
    expect(out).toEqual([
      {
        iter: 3,
        toolName: "file-write",
        effect: "write",
        tier: "system1",
        model: "qwen3:4b",
        decision: "approve",
        confidence: 0.91,
        rationale: "Writes inside the workspace; matches the user's request.",
        latencyMs: 420,
      },
      {
        iter: 4,
        toolName: "shell-execute",
        effect: "destructive",
        tier: "redline",
        decision: "deny",
        rationale: "rm -rf matches the red-line floor.",
        latencyMs: 1,
      },
    ]);
    expect("model" in out[1]!).toBe(false);
    expect("confidence" in out[1]!).toBe(false);
  });

  it("falls back to the event iter when the entry has no iteration", () => {
    const { iteration: _drop, ...noIter } = system1;
    expect(extractApprovalJudgments([ledger([noIter], 7)])[0]?.iter).toBe(7);
  });

  it("skips malformed and other-kind entries", () => {
    const out = extractApprovalJudgments([
      ledger([
        { kind: "tool-invocation", toolName: "x" },
        { kind: "approval-judged", toolName: "x" },
        { ...system1, decision: "maybe" },
        { ...system1, latencyMs: "fast" },
        { ...system1, effect: 5 },
        redline,
      ]),
    ]);
    expect(out.map((j) => j.toolName)).toEqual(["shell-execute"]);
  });

  it("truncates rationale to 200 chars", () => {
    const out = extractApprovalJudgments([ledger([{ ...system1, rationale: "x".repeat(500) }])]);
    expect(out[0]?.rationale.length).toBe(200);
  });

  it("never copies non-whitelisted fields", () => {
    const out = extractApprovalJudgments([
      ledger([{ ...system1, args: { path: "/etc/shadow" }, apiKey: "sk-secret-123", stepId: "s1" }]),
    ]);
    const dump = JSON.stringify(out);
    expect(dump).not.toContain("sk-secret-123");
    expect(dump).not.toContain("/etc/shadow");
    expect(Object.keys(out[0]!).sort()).toEqual(
      ["confidence", "decision", "effect", "iter", "latencyMs", "model", "rationale", "tier", "toolName"],
    );
  });
});

describe("debrief rendering", () => {
  const withApprovals = (): TraceEvent[] => [
    startEvent,
    ledger([{ ...system1, args: { token: "sk-secret-123" } }, redline]),
  ];

  it("renders the Approvals section in markdown", () => {
    const md = renderDebrief(foldDebrief(withApprovals(), runId), "markdown");
    expect(md).toContain("Approvals (answer-for-me)");
    expect(md).toContain("iter 3 file-write [write] system1/qwen3:4b → approve conf 0.91 420ms");
    expect(md).toContain("iter 4 shell-execute [destructive] redline → deny 1ms");
    expect(md).not.toContain("sk-secret-123");
  });

  it("includes approvalJudgments in JSON without leaking extra fields", () => {
    const json = renderDebrief(foldDebrief(withApprovals(), runId), "json");
    const parsed = JSON.parse(json) as { approvalJudgments: { toolName: string }[] };
    expect(parsed.approvalJudgments.map((j) => j.toolName)).toEqual(["file-write", "shell-execute"]);
    expect(json).not.toContain("sk-secret-123");
  });

  it("absent facts: no section, empty array in JSON", () => {
    const events = [startEvent, ledger([{ kind: "tool-invocation", toolName: "x" }])];
    const d = foldDebrief(events, runId);
    expect(d.approvalJudgments).toEqual([]);
    expect(renderDebrief(d, "markdown")).not.toContain("Approvals");
    const parsed = JSON.parse(renderDebrief(d, "json")) as { approvalJudgments: unknown[] };
    expect(parsed.approvalJudgments).toEqual([]);
  });
});

describe("replay formatEventLine", () => {
  it("prints one approval line per approval-judged entry", () => {
    const line = formatEventLine(ledger([system1, redline]));
    const lines = line.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("[approval]");
    expect(lines[0]).toContain("file-write [write] system1/qwen3:4b approve conf=0.91 420ms");
    expect(lines[1]).toContain("shell-execute [destructive] redline deny");
  });

  it("keeps the generic line when no approval-judged entries are present", () => {
    const line = formatEventLine(ledger([{ kind: "tool-invocation", toolName: "x" }]));
    expect(line).toContain("ledger-entry");
    expect(line).not.toContain("[approval]");
  });

  it("does not leak extra entry fields", () => {
    const line = formatEventLine(ledger([{ ...system1, apiKey: "sk-secret-123" }]));
    expect(line).not.toContain("sk-secret-123");
  });
});
