/** Server-render of the Judgments tab: approval judgments first, then the run's other judgments. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { foldApprovalJudgments, foldJudgments, type JudgmentEventLike } from "@reactive-agents/ui-core";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "RunJudgments.svelte");
const text = (html: string): string =>
  html
    .replace(/<!--[^]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const render = async (events: readonly JudgmentEventLike[]): Promise<string> =>
  text(await renderComponent(file, { ledger: foldJudgments(events), approvals: foldApprovalJudgments(events) }));

const judged = (entry: Record<string, unknown>): JudgmentEventLike => ({
  type: "LedgerEntryAppended",
  payload: { entries: [{ kind: "approval-judged", toolName: "shell-execute", effect: "unknown", latencyMs: 25, ...entry }] },
  ts: 1,
});

describe("RunJudgments", () => {
  test("shows an approval judgment's tool, decision, model, confidence, latency and reason", async () => {
    const html = await render([
      judged({ tier: "system1", model: "nimble", decision: "escalate-to-human", confidence: 0.95, rationale: "The judge escalated the call." }),
    ]);
    for (const part of ["Left to a person", "shell-execute", "nimble", "95%", "25 ms", "The judge escalated the call."]) expect(html).toContain(part);
    // Only approval judgments: no empty note and no "0 judgments" line.
    expect(html).not.toContain("asked no judgments");
    expect(html).not.toContain("0 judgment");
  });

  test("a judge that timed out shows no confidence, and a fixed rule names itself instead of a model", async () => {
    const html = await render([
      judged({ tier: "system1", model: "nimble", decision: "escalate-to-human", rationale: "timed out after 300ms" }),
      judged({ tier: "redline", decision: "escalate-to-human", rationale: "Red-line floor: secret path" }),
    ]);
    expect(html).toContain("timed out after 300ms");
    expect(html).toContain("Confidence -");
    expect(html).toContain("fixed safety rule");
    expect(html).toContain("Red-line floor: secret path");
  });

  test("lists the run's other judgments below, and says so when there are none at all", async () => {
    const ask: JudgmentEventLike = {
      type: "JudgmentEvaluated",
      payload: { site: "agent.judge", backend: "jev", latencyMs: 5, answers: [{ id: "tone", kind: "choice", value: "formal", confidence: 0.9 }] },
      ts: 2,
    };
    const html = await render([ask, judged({ tier: "system1", model: "nimble", decision: "approve", confidence: 0.9, rationale: "Safe." })]);
    expect(html.indexOf("Approved")).toBeGreaterThan(-1);
    expect(html.indexOf("Approved")).toBeLessThan(html.indexOf("tone · choice"));
    expect(html).toContain("1 judgment.");
    expect(await render([])).toContain("This run asked no judgments.");
  });
});
