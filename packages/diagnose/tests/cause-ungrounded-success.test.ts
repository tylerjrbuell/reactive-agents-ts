// Run: bun test packages/diagnose/tests/cause-ungrounded-success.test.ts --timeout 15000
//
// `rax-diagnose cause` / `attribute` on the coding-agent spike (2026-11-30, gap
// N1): a success whose task asked for a change and whose tool results show no
// successful action is `ungrounded-success`, attributed to the harness. The
// fixtures are the trimmed spike traces in packages/trace/tests/fixtures.
import { describe, it, expect, afterAll } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeCause, attributeFailure, loadTrace } from "@reactive-agents/trace";
import { classifyDirectories, renderCauseReport } from "../src/commands/cause.js";
import { attributeDirectories } from "../src/commands/attribute.js";

const FIX = resolve(import.meta.dir, "../../trace/tests/fixtures");
const NAMES = ["coding-spike-ungrounded-no-call", "coding-spike-ungrounded-read-only", "coding-spike-grounded-edit"] as const;
const tmp = mkdtempSync(join(tmpdir(), "diagnose-ungrounded-"));
for (const n of NAMES) copyFileSync(join(FIX, `${n}.jsonl`), join(tmp, `${n}.jsonl`));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("rax-diagnose — ungrounded-success on the coding-spike traces", () => {
  it("cause --all: the two false successes get ungrounded-success, the genuine pass does not", async () => {
    const byRun = Object.fromEntries((await classifyDirectories([tmp])).map((c) => [c.analysis.runId, c.analysis.cause]));
    expect(byRun).toEqual({
      "01M8QJCBYPV2HS2W9JF35574YK": "ungrounded-success",
      "01M8QJ657HJK3VYXGN8594VC9N": "ungrounded-success",
      "01M8QJADWG1C98Y9V7BEB8PS18": "none",
    });
  });

  it("attribute --all: the false successes are harness failures, the pass is not-failed", async () => {
    const byRun = Object.fromEntries((await attributeDirectories([tmp])).map((c) => [c.attribution.runId, c.attribution.reason]));
    expect(byRun).toEqual({
      "01M8QJCBYPV2HS2W9JF35574YK": "harness:ungrounded-success",
      "01M8QJ657HJK3VYXGN8594VC9N": "harness:ungrounded-success",
      "01M8QJADWG1C98Y9V7BEB8PS18": "not-failed",
    });
  });

  it("single-run report names the cause, the task verb and the action counts", async () => {
    const trace = await loadTrace(join(tmp, "coding-spike-ungrounded-no-call.jsonl"));
    const out = renderCauseReport(analyzeCause(trace), attributeFailure(trace));
    expect(out).toContain("cause=ungrounded-success/no-action");
    expect(out).toContain('the task asks for a change: "fix it so all tests pass"');
    expect(out).toContain("action calls: 0 succeeded, 0 failed or refused");
    expect(out).toContain("attribution harness (harness:ungrounded-success)");
  });
});
