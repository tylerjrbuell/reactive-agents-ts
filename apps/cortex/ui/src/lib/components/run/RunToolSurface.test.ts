/** Server-render of the Tool surface tab: what the model could call, and why each other tool is out. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { foldToolSurface, type ToolSurfaceEventLike } from "@reactive-agents/ui-core";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "RunToolSurface.svelte");
const text = (html: string): string =>
  html
    .replace(/<!--[^]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const surface: ToolSurfaceEventLike = {
  type: "ToolSurfaceResolvedEmitted",
  ts: 5,
  payload: {
    taskId: "run-1",
    iteration: 2,
    visible: ["web-search", "file-read"],
    callable: ["web-search", "file-read"],
    reasons: [
      { tool: "shell-execute", reason: "hidden: classification-pruned (not required/relevant/allowed/meta)" },
      { tool: "load_mcp_server", reason: "hidden: something the kernel added later" },
    ],
  },
};

const render = async (events: readonly ToolSurfaceEventLike[], props: Record<string, unknown> = {}): Promise<string> =>
  text(await renderComponent(file, { view: foldToolSurface(events), ...props }));

describe("RunToolSurface", () => {
  test("groups the tools the model could call apart from the hidden ones, each hidden tool with its reason", async () => {
    const html = await render([surface]);
    expect(html).toContain("2 callable");
    expect(html).toContain("2 hidden");
    expect(html).toContain("Callable");
    expect(html).toContain("Hidden");
    expect(html.indexOf("web-search")).toBeLessThan(html.indexOf("shell-execute"));
    expect(html).toContain("Pruned for this task");
    // An unknown reason code is shown as the kernel recorded it.
    expect(html).toContain("hidden: something the kernel added later");
    expect(html).toContain("iteration 2");
  });

  test("a search narrows the list to the tools that match", async () => {
    const html = await render([surface], { initialQuery: "shell" });
    expect(html).toContain("shell-execute");
    expect(html).not.toContain("web-search");
    expect(await render([surface], { initialQuery: "zzz" })).toContain("No tool matches");
  });

  test("a run that recorded no tool surface says so, and says why a tool may still be missing", async () => {
    const html = await render([]);
    expect(html).toContain("did not record a tool surface");
  });
});
