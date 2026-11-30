import { describe, expect, test } from "bun:test";
import { describeTypeScript, docPathOf, docUrlOf } from "../src/build/collect.js";
import { extractHeadings, mdxToMarkdown, slugifyHeading, splitFrontmatter } from "../src/build/markdown.js";
import { tokenize } from "../src/search.js";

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

describe("mdxToMarkdown", () => {
  test("drops ESM imports (incl. multi-line), MDX comments and component tags; keeps children and fences", () => {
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
    ].join("\n");
    const out = mdxToMarkdown(src);
    expect(out).not.toContain("@astrojs");
    expect(out).not.toContain("hidden");
    expect(out).not.toContain("<Tabs");
    expect(out).not.toContain("TabItem");
    expect(out).not.toContain("<Card");
    expect(out).not.toContain("Multi-line tag");
    expect(out).toContain("`Layer<R>` and `Effect<A, E>`");
    expect(out).toContain("import { ReactiveAgents } from 'reactive-agents';");
    expect(out).toContain("const x: Array<Foo> = [];");
    expect(out).toContain("Card body.");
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
