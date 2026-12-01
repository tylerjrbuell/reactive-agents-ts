/** Server-render of a Timeline harness row: label and severity in the row, reason and Inspect call once opened. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";
import type { TimelineRow } from "../stores/timeline-filter.js";

const file = join(import.meta.dir, "TimelineRow.svelte");
const row: TimelineRow = {
  id: "5-guard-fired",
  seq: 5,
  ts: 1,
  iteration: 3,
  category: "harness",
  kind: "guard-fired",
  title: "Early stop: redirect nudge was ignored",
  harness: { kind: "early-stop", severity: "bad", title: "Early stop: redirect nudge was ignored", reason: "redirect nudge was ignored", loop: 3, relatedToolName: "notion/notion-create-pages" },
};

describe("TimelineRow harness row", () => {
  test("collapsed: the labelled title with its severity accent", async () => {
    const html = await renderComponent(file, { row, expanded: false, onToggle: () => {} });
    expect(html).toContain('data-testid="harness-row"');
    expect(html).toContain('data-sev="bad"');
    expect(html).toContain("Early stop: redirect nudge was ignored");
  });

  test("opened: the reason, the tool and loop, and Inspect call only when a call is known", async () => {
    const withCall = await renderComponent(file, { row, expanded: true, onToggle: () => {}, onInspectLoop: () => {} });
    expect(withCall).toContain("notion/notion-create-pages");
    expect(withCall).toContain("loop 3");
    expect(withCall).toContain("Inspect call");
    const without = await renderComponent(file, { row, expanded: true, onToggle: () => {} });
    expect(without).not.toContain("Inspect call");
  });
});
