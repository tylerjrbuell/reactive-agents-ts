/** Server-render of the run view's sub-agent tree. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readable } from "svelte/store";
import { renderComponent } from "../kit/test-render.js";
import type { HierarchyNode, RunHierarchy } from "$lib/run-hierarchy.js";

const file = join(import.meta.dir, "RunChildren.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const node = (runId: string, name: string, depth: number, children: HierarchyNode[] = [], task?: string, runEnding?: string): HierarchyNode =>
  ({ agent: { runId, name, task, runEnding, status: "completed", depth }, children }) as unknown as HierarchyNode;

const render = (roots: HierarchyNode[], runId: string): Promise<string> =>
  renderComponent(file, { runId }, new Map([["agentStore", { hierarchy: readable({ roots } as unknown as RunHierarchy) }]])).then(markup);

describe("RunChildren", () => {
  const tree = [node("task-p", "root", 0, [node("task-c1", "alpha", 1, [node("task-g1", "gamma", 2, [], undefined, "partial")], "Find sources")])];

  test("lists each child with its task, result and a link to its run", async () => {
    const html = await render(tree, "task-p");
    expect(html).toContain("Sub-agents");
    expect(html).toContain('href="/run/task-c1"');
    expect(html).toContain("Find sources");
    expect(html).toContain("partial");
    expect(html).toContain('data-depth="2"');
  });
  test("each row announces its tree level to assistive tech", async () => {
    const html = await render(tree, "task-p");
    expect(html).toContain("Sub-agent level 1:");
    expect(html).toContain("Sub-agent level 2:");
  });
  test("renders nothing for a run with no children", async () => {
    const html = await render(tree, "task-g1");
    expect(html).not.toContain("run-children");
  });
});
