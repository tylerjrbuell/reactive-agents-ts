/** Server-render pin: the stop card lists what is left as a bulleted list, not a comma run-on. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const render = (kind: string, props: Record<string, unknown> = {}) =>
  renderComponent(join(import.meta.dir, "ContinueStopped.svelte"), {
    kind,
    stop: { kind, reason: "x", toolsDone: [], unfinished: [], iteration: 3 },
    onContinue: () => {},
    ...props,
  });
const actions = (html: string): string[] => [...html.matchAll(/data-action="([a-z]+)"/g)].map((m) => m[1] ?? "");

describe("ContinueStopped offers the flow that fits why the run stopped", () => {
  test("paused: Resume only, no iteration count, no failure framing", async () => {
    const html = await render("user-paused", { onRetry: () => {} });
    expect(actions(html)).toEqual(["resume"]);
    expect(html).not.toMatch(/iterations|More steps|Adjust/);
  });
  test("stopped: Continue and Retry", async () => {
    expect(actions(await render("user-stopped", { onRetry: () => {} }))).toEqual(["continue", "retry"]);
  });
  test("budget: Retry then Adjust; the iteration field is not shown until Adjust opens", async () => {
    const html = await render("budget", { onRetry: () => {} });
    expect(actions(html)).toEqual(["retry", "adjust"]);
    expect(html).not.toContain("More iterations");
  });
  test("Runs page (no Retry): the same-run action leads", async () => {
    expect(actions(await render("budget"))).toEqual(["continue", "adjust"]);
  });
});

describe("ContinueStopped", () => {
  test("'Left to do' is a list with trailing periods stripped, capped at 5 plus 'and N more'", async () => {
    const unfinished = ["Check pager settings (on-call).", "Retrieve the rota.", "Draft the summary", "Send it.", "File the ticket.", "Archive.", "Close out."];
    const html = await renderComponent(join(import.meta.dir, "ContinueStopped.svelte"), {
      kind: "user-stopped",
      stop: { kind: "user-stopped", reason: "user", toolsDone: [], unfinished, iteration: 3 },
      onContinue: () => {},
    });
    const items = [...html.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]);
    expect(items).toEqual(["Check pager settings (on-call)", "Retrieve the rota", "Draft the summary", "Send it", "File the ticket", "and 2 more"]);
    expect(html).not.toContain("., ");
  });
});
