/** Server-render of the run view's sub-agent tree. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { RunChildRow } from "$lib/run-children.js";

const file = join(import.meta.dir, "RunChildren.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const row = (over: Partial<RunChildRow>): RunChildRow => ({
  runId: "task-c1",
  name: "alpha",
  depth: 1,
  status: { tone: "done", label: "Finished" },
  href: "/run/task-c1",
  ...over,
});

describe("RunChildren", () => {
  test("lists each child with its status, task and a link to its run", async () => {
    const html = markup(await renderComponent(file, { rows: [row({ task: "Find sources" }), row({ runId: "task-g1", name: "gamma", depth: 2, href: "/run/task-g1", result: "partial" })] }));
    expect(html).toContain("Sub-agents");
    expect(html).toContain('href="/run/task-c1"');
    expect(html).toContain("Finished");
    expect(html).toContain("Find sources");
    expect(html).toContain("partial");
    expect(html).toContain('data-depth="2"');
  });
  test("renders nothing for a run with no children", async () => {
    const html = markup(await renderComponent(file, { rows: [] }));
    expect(html).not.toContain("run-children");
  });
});
