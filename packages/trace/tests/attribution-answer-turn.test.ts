import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { attributeFailure, loadTrace } from "../src/index.js";

// Pins for the answer-turn instrument fault (2026-12-01 failure-mode coverage map,
// wiki/Research/Harness-Reports/2026-12-01-failure-mode-coverage.md, OPEN #1).
// The exit gate grants one think turn with NO tools (`exit-gate-answer-turn`);
// mimo-v2.6 replied with a tool call, the harness refused it, and the run ended
// failed / stall_deliverable. `harness:tool-not-offered` read the deliberate
// zero-tool request as a disclosure gap. Fixtures: real Cortex traces trimmed by
// event kind, long strings clipped, workspace ids scrubbed.

const fixture = (name: string): string => join(import.meta.dir, "fixtures", name);
const attribute = async (name: string) => attributeFailure(await loadTrace(fixture(name)));

describe("a tool call on the exit gate's answer turn", () => {
  it("01M8QV2G: is harness:answer-turn-tool-call (decisive), not tool-not-offered", async () => {
    // Answer-turn signal seq 1532, exchange seq 1535 (toolSchemaNames []), native
    // call notion_notion-list-recent-pages, refused seq 1541; notion-update-page had
    // succeeded earlier; run-completed seq 1562 failure / stall_deliverable.
    const a = await attribute("cortex-answer-turn-tool-call-after-write.jsonl");
    expect(a.verdict).toBe("harness");
    expect(a.reason).toBe("harness:answer-turn-tool-call");
    expect(a.confidence).toBe("decisive");
    expect(a.alsoMatched).not.toContain("harness:tool-not-offered");
    expect(a.evidence.some((e) => e.seq === 1535 && e.detail.includes("notion_notion-list-recent-pages"))).toBe(true);
    expect(a.evidence.some((e) => e.seq === 1541)).toBe(true);
    expect(a.evidence.some((e) => e.detail.includes("notion/notion-update-page"))).toBe(true);
  });

  it("01M8QWXE: two successful updates, then a call on the answer turn: same reason", async () => {
    // Answer-turn signal seq 461, exchange seq 464 asks for notion_notion-update-page,
    // refused seq 470; notion-update-page ran ok at seq 398 and 449.
    const a = await attribute("cortex-answer-turn-tool-call-two-writes.jsonl");
    expect(a.reason).toBe("harness:answer-turn-tool-call");
    expect(a.confidence).toBe("decisive");
    expect(a.alsoMatched).not.toContain("harness:tool-not-offered");
    expect(a.evidence.some((e) => e.seq === 464 && e.detail.includes("notion_notion-update-page"))).toBe(true);
  });

  it("a request that should have offered the tool stays harness:tool-not-offered", async () => {
    // D1 synthetic: zero-tool turns with no withhold signal (a strategy switch, not an answer turn).
    const a = await attribute("synthetic-write-not-offered.jsonl");
    expect(a.reason).toBe("harness:tool-not-offered");
    expect(a.alsoMatched).not.toContain("harness:answer-turn-tool-call");
  });
});
