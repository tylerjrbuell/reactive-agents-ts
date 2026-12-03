import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { describeTypeScript, docPathOf, docUrlOf } from "../src/build/collect.js";
import { loadDocsSite } from "../src/build/docs-site.js";
import { extractHeadings, slugifyHeading, splitFrontmatter } from "../src/build/markdown.js";
import { DOC_TYPES } from "../src/content.js";
import { tokenize } from "../src/search.js";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

describe("splitFrontmatter", () => {
  test("reads scalars, quoted values and folded block scalars; skips nested keys", () => {
    const src = [
      "---",
      "title: MCP tools",
      'slug: "guides/x"',
      "description: >-",
      "  Connect servers:",
      "  stdio and http.",
      "sidebar:",
      "  order: 5",
      "---",
      "",
      "Body here.",
    ].join("\n");
    const { data, body } = splitFrontmatter(src);
    expect(data).toEqual({ title: "MCP tools", slug: "guides/x", description: "Connect servers: stdio and http." });
    expect(body.trim()).toBe("Body here.");
  });

  test("no frontmatter returns the source unchanged", () => {
    expect(splitFrontmatter("# Hi\n").body).toBe("# Hi\n");
  });
});

describe("page conversion (the docs site's markdown-twin conversion, loaded by loadDocsSite)", () => {
  test("drops ESM imports (incl. multi-line), MDX comments and component tags; keeps children, labels and fences", async () => {
    const site = await loadDocsSite(REPO_ROOT);
    if ("_tag" in site) throw new Error(site.message);
    const src = [
      "import { Tabs, TabItem } from '@astrojs/starlight/components';",
      "import {",
      "  Card,",
      "} from '@astrojs/starlight/components'",
      "",
      "{/* hidden */}",
      "{/*",
      "  multi-line hidden",
      "*/}",
      "Intro with `Layer<R>` and `Effect<A, E>` in code.",
      "",
      '<Tabs syncKey="syntax">',
      '  <TabItem label="Builder">',
      "```ts",
      "import { ReactiveAgents } from 'reactive-agents';",
      "const x: Array<Foo> = [];",
      "```",
      "  </TabItem>",
      "</Tabs>",
      "<Card",
      '  title="Multi-line tag"',
      ">",
      "Card body.",
      "</Card>",
      '<Aside type="caution" title="Heads up">',
      "Aside body with a [link](/guides/memory/#tiers) and a [relative one](../quickstart/).",
      "</Aside>",
      "<SomeFutureBlock mode=\"x\">",
      "Unknown component body.",
      "</SomeFutureBlock>",
    ].join("\n");
    const out = site.toMarkdown(src, { mdx: true, slug: "guides/tools/mcp-tools" });
    expect(out).not.toContain("@astrojs");
    expect(out).not.toContain("hidden");
    expect(out).not.toMatch(/<\/?(Tabs|TabItem|Card|Aside|SomeFutureBlock)\b/);
    // Labels that were attributes stay as text: nothing a reader saw is lost.
    expect(out).toContain("**Builder:**");
    expect(out).toContain("**Multi-line tag**");
    expect(out).toContain("**Caution: Heads up**");
    // An unknown block component degrades to its text content.
    expect(out).toContain("Unknown component body.");
    expect(out).toContain("`Layer<R>` and `Effect<A, E>`");
    expect(out).toContain("import { ReactiveAgents } from 'reactive-agents';");
    expect(out).toContain("const x: Array<Foo> = [];");
    expect(out).toContain("Card body.");
    // Site-relative and page-relative links become absolute page URLs (not `.md` twin URLs).
    expect(out).toContain("[link](https://docs.reactiveagents.dev/guides/memory/#tiers)");
    expect(out).toContain("[relative one](https://docs.reactiveagents.dev/guides/tools/quickstart/)");
  });

  test("an entry list in a .md page keeps its headings and prose; only the wrapper div goes", async () => {
    const site = await loadDocsSite(REPO_ROOT);
    if ("_tag" in site) throw new Error(site.message);
    const src = ['<div class="api-entries">', "", "#### `--agent <file>`", "", "*Default:* none", "", "Path to an agent file. Returns `Promise<AgentResult>`.", "", "</div>", "", "After."].join("\n");
    const out = site.toMarkdown(src, { mdx: false, slug: "reference/cli/serve" });
    expect(out).not.toContain("<div");
    expect(out).not.toContain("</div>");
    expect(out).toContain("#### `--agent <file>`\n\n*Default:* none\n\nPath to an agent file. Returns `Promise<AgentResult>`.\n\nAfter.");
    expect(extractHeadings(out)).toEqual([{ depth: 4, text: "--agent <file>", anchor: "--agent-file" }]);
  });

  test("the docs site's kind list is the four DOC_TYPES, and every sidebar page has a group", async () => {
    const site = await loadDocsSite(REPO_ROOT);
    if ("_tag" in site) throw new Error(site.message);
    expect([...site.kinds].sort()).toEqual([...DOC_TYPES].sort());
    expect(site.groups.length).toBeGreaterThan(5);
    expect(site.isReleaseNotes("guides/whats-new")).toBe(true);
    expect(site.isReleaseNotes("guides/whats-new/v0-19")).toBe(true);
    expect(site.isReleaseNotes("guides/quickstart")).toBe(false);
    // Each group opens on its overview page, at position 1.
    for (const group of site.groups) {
      const first = [...site.places.values()].find((p) => p.group === group && p.position === 1);
      expect({ group, overview: first?.overview }).toEqual({ group, overview: true });
    }
  });

  test("a checkout without the docs site sources is a CollectError, not a crash", async () => {
    const missing = await loadDocsSite(resolve(REPO_ROOT, "packages/docs-mcp/tests"));
    expect("_tag" in missing && missing.message).toContain("docs site: source missing");
  });
});

describe("headings", () => {
  test("ATX headings outside fences, github-slugger anchors", () => {
    const md = "## Step 3 — Connect an `MCP` server\n```sh\n# not a heading\n```\n### [Linked](https://x) title";
    expect(extractHeadings(md)).toEqual([
      { depth: 2, text: "Step 3 — Connect an MCP server", anchor: "step-3--connect-an-mcp-server" },
      { depth: 3, text: "Linked title", anchor: "linked-title" },
    ]);
    expect(slugifyHeading("runStream(input, options?)")).toBe("runstreaminput-options");
  });
});

describe("collect helpers", () => {
  test("docs route paths and URLs", () => {
    expect(docPathOf("guides/tools/mcp-tools.mdx")).toBe("guides/tools/mcp-tools");
    expect(docPathOf("features/cortex/index.mdx")).toBe("features/cortex");
    expect(docPathOf("index.mdx")).toBe("index");
    expect(docUrlOf("index")).toBe("https://docs.reactiveagents.dev/");
    expect(docUrlOf("guides/quickstart")).toBe("https://docs.reactiveagents.dev/guides/quickstart/");
  });

  test("example title and summary from the leading JSDoc", () => {
    const src = "/**\n * Example 06: MCP Filesystem\n *\n * Connects to a filesystem server\n * over stdio.\n *\n * Usage: x\n */\nexport {};";
    expect(describeTypeScript(src, "f.ts")).toEqual({ title: "Example 06: MCP Filesystem", summary: "Connects to a filesystem server over stdio." });
    expect(describeTypeScript("export {};", "f.ts")).toEqual({ title: "f.ts", summary: "" });
  });

  test("tokenize indexes identifiers whole and by camelCase parts, without stopwords", () => {
    expect(tokenize("withMCP")).toEqual(["withmcp", "mcp"]);
    expect(tokenize("how do I add memory")).toEqual(["memory"]);
    expect(tokenize("defineTool tool_name")).toEqual(["definetool", "define", "tool", "tool_name", "tool", "name"]);
  });
});
