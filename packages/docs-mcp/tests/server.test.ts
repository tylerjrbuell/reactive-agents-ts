import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { collectContent } from "../src/build/collect.js";
import { extractHeadings } from "../src/build/markdown.js";
import type { ContentBundle } from "../src/content.js";
import { DOC_TYPES, parseContentBundle } from "../src/content.js";
import { attributedUrl, createDocsServer, DOCS_ATTRIBUTION, TOOL_NAMES } from "../src/server.js";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

let bundle: ContentBundle;
let client: Client;

const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  const r = await client.callTool({ name, arguments: args });
  // The SDK types callTool's result loosely (it also covers the legacy toolResult shape).
  return r as CallToolResult;
}

beforeAll(async () => {
  const collected = await collectContent(REPO_ROOT, "0.0.0-test");
  if ("_tag" in collected) throw new Error(collected.message);
  bundle = collected;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "docs-mcp-test", version: "0.0.0" });
  await Promise.all([createDocsServer(bundle).connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client.close();
});

describe("content bundle", () => {
  test("collects docs, skills and examples from the repo and round-trips through validation", () => {
    expect(bundle.docs.length).toBeGreaterThan(50);
    expect(bundle.skills.length).toBeGreaterThan(10);
    expect(bundle.examples.length).toBeGreaterThan(20);
    expect(bundle.docs.some((d) => d.path === "404")).toBe(false);
    const parsed = parseContentBundle(JSON.parse(JSON.stringify(bundle)));
    expect(parsed._tag).toBe("Ok");
    expect(parseContentBundle({ format: 3 })._tag).toBe("ContentError");
  });

  test("the loader rejects a format 1 bundle and a page without a valid kind or sidebar place", () => {
    const good: unknown = JSON.parse(JSON.stringify(bundle));
    const withDocs = (edit: (page: Record<string, unknown>) => void, extra: Record<string, unknown> = {}): unknown => {
      const copy = JSON.parse(JSON.stringify(good)) as { docs: Record<string, unknown>[] };
      const first = copy.docs[0];
      if (first !== undefined) edit(first);
      return { ...copy, ...extra };
    };
    const old = parseContentBundle(withDocs(() => undefined, { format: 1 }));
    expect(old._tag === "ContentError" && old.message).toContain("unsupported content format 1");
    expect(parseContentBundle(withDocs((p) => delete p["docType"]))._tag).toBe("ContentError");
    expect(parseContentBundle(withDocs((p) => (p["docType"] = "guide")))._tag).toBe("ContentError");
    expect(parseContentBundle(withDocs((p) => (p["mixed"] = "true")))._tag).toBe("ContentError");
    expect(parseContentBundle(withDocs((p) => delete p["group"]))._tag).toBe("ContentError");
    expect(parseContentBundle(withDocs((p) => (p["position"] = "1")))._tag).toBe("ContentError");
    expect(parseContentBundle(withDocs(() => undefined, { groups: "Build" }))._tag).toBe("ContentError");
  });

  test("every page has one of the four kinds; every page but the home page has a sidebar group and place", () => {
    expect(bundle.docs.filter((d) => !(DOC_TYPES as readonly string[]).includes(d.docType)).map((d) => d.path)).toEqual([]);
    expect(bundle.docs.filter((d) => d.group === "").map((d) => d.path)).toEqual(["index"]);
    expect(bundle.docs.filter((d) => d.group !== "" && !bundle.groups.includes(d.group)).map((d) => d.path)).toEqual([]);
    for (const kind of DOC_TYPES) expect(bundle.docs.some((d) => d.docType === kind)).toBe(true);
    expect(bundle.docs.some((d) => d.mixed)).toBe(true);
    // One overview per group, first in the group; positions run 1..n without gaps.
    for (const group of bundle.groups) {
      const pages = bundle.docs.filter((d) => d.group === group).sort((a, b) => a.position - b.position);
      expect({ group, positions: pages.map((d) => d.position) }).toEqual({ group, positions: pages.map((_, i) => i + 1) });
      expect({ group, overviews: pages.filter((d) => d.overview).map((d) => d.position) }).toEqual({ group, overviews: [1] });
    }
    // Release notes are the What's New pages, and nothing else.
    const notes = bundle.docs.filter((d) => d.releaseNote).map((d) => d.path);
    expect(notes).toContain("guides/whats-new");
    expect(notes.filter((p) => p !== "guides/whats-new" && !p.startsWith("guides/whats-new/"))).toEqual([]);
    expect(bundle.docs.filter((d) => !d.releaseNote && d.path.startsWith("guides/whats-new")).map((d) => d.path)).toEqual([]);
  });

  test("no page body carries a component tag, an entry-list wrapper, an MDX import or an aside fence", () => {
    const offenders: string[] = [];
    for (const d of bundle.docs) {
      let fence: string | null = null;
      for (const line of d.body.split("\n")) {
        const f = /^\s*(`{3,}|~{3,})/.exec(line);
        if (f && fence === null) {
          fence = f[1] ?? "```";
          continue;
        }
        if (fence !== null) {
          if (line.trim().startsWith(fence)) fence = null;
          continue;
        }
        // Inline code and escaped brackets (`\<A, E, R\>`) are prose, not tags.
        const prose = line.replace(/`[^`]*`/g, "").replace(/\\[<>]/g, "");
        if (/<\/?[A-Z][\w.]*(\s[^<>]*)?\/?>/.test(prose) || /class="api-entries"/.test(prose) || /^import\s.+from\s+['"]/.test(prose) || /^:::/.test(prose))
          offenders.push(`${d.path}: ${line.trim().slice(0, 100)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("site-relative links become absolute docs URLs", () => {
    const linked = bundle.docs.filter((d) => d.body.includes("](/") && !d.body.includes("](//"));
    expect(linked.map((d) => d.path)).toEqual([]);
  });
});

describe("MCP server over a real client", () => {
  test("handshake advertises name, version and instructions", () => {
    expect(client.getServerVersion()).toEqual({ name: "reactive-agents-docs", version: "0.0.0-test" });
    expect(client.getInstructions()).toContain("search_docs");
  });

  test("lists every tool with a JSON Schema input and read-only annotations", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.description?.length ?? 0).toBeGreaterThan(20);
      expect(t.annotations?.readOnlyHint).toBe(true);
    }
  });

  test("search_docs('withMCP') ranks the MCP tools guide in the top 3", async () => {
    const r = await call("search_docs", { query: "withMCP" });
    expect(r.isError).toBeFalsy();
    const { results } = r.structuredContent as { results: { id: string; kind: string; url?: string }[] };
    const top3 = results.slice(0, 3).map((h) => h.id);
    expect(top3).toContain("guides/tools/mcp-tools");
    expect(textOf(r)).toContain('get_doc("guides/tools/mcp-tools")');
    expect(results.find((h) => h.id === "guides/tools/mcp-tools")?.url).toStartWith(
      "https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=docs-mcp",
    );
  });

  test("attributedUrl adds utm_source=docs-mcp once, before any anchor", () => {
    const base = "https://docs.reactiveagents.dev/guides/memory/";
    expect(attributedUrl(base)).toBe(`${base}?utm_source=docs-mcp`);
    expect(attributedUrl(`${base}#tiers`)).toBe(`${base}?utm_source=docs-mcp#tiers`);
    expect(attributedUrl(`${base}?v=2#tiers`)).toBe(`${base}?v=2&utm_source=docs-mcp#tiers`);
    // Already labelled (by this server or anyone else): left alone, never doubled.
    expect(attributedUrl(attributedUrl(`${base}#tiers`))).toBe(`${base}?utm_source=docs-mcp#tiers`);
    expect(attributedUrl(`${base}?utm_source=newsletter`)).toBe(`${base}?utm_source=newsletter`);
    expect(DOCS_ATTRIBUTION).toBe("utm_source=docs-mcp");
  });

  test("every docs URL the server adds to a result carries utm_source=docs-mcp exactly once", async () => {
    const DOCS_URL = /https:\/\/docs\.reactiveagents\.dev[^\s"'<>)\]\\]*/g;
    const offenders = (label: string, payload: string): string[] =>
      (payload.match(DOCS_URL) ?? [])
        .filter((u) => u.split("utm_source=docs-mcp").length !== 2 || (u.includes("#") && u.indexOf("#") < u.indexOf("?utm_source")))
        .map((u) => `${label}: ${u}`);
    const bad: string[] = [];
    let seen = 0;
    const check = (label: string, payload: string): void => {
      seen += (payload.match(DOCS_URL) ?? []).length;
      bad.push(...offenders(label, payload));
    };
    // search_docs: the `url` of each structured hit and the URL line of each text row, including hits with a
    // `#anchor`. Snippets are page text and are not rewritten.
    for (const query of ["withMCP", "durable runs resume", "memory tiers", "cost budget limit", "zzqqxxnotaword"]) {
      const r = await call("search_docs", { query, limit: 20 });
      const urls = ((r.structuredContent as { results: { url?: string }[] }).results ?? []).map((h) => h.url ?? "");
      const urlLines = textOf(r)
        .split("\n")
        .filter((l) => /^\s+https:\/\//.test(l));
      check(`search_docs(${query})`, [...urls, ...urlLines].join("\n"));
    }
    // not_found suggestions, version, and the tools that return no docs URL of their own.
    check("get_doc not_found", JSON.stringify(await call("get_doc", { path: "guides/mcp-tool" })));
    check("version", JSON.stringify(await call("version")));
    check("list_skills", JSON.stringify(await call("list_skills")));
    check("list_examples", JSON.stringify(await call("list_examples")));
    // get_doc and the docs resource: the `Source:` line is the server's; the page body below it is not rewritten.
    const sourceLine = (t: string): string => t.split("\n").find((l) => l.startsWith("Source: ")) ?? "";
    const page = textOf(await call("get_doc", { path: "guides/tools/mcp-tools" }));
    expect(sourceLine(page)).toContain("https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=docs-mcp ");
    check("get_doc Source", sourceLine(page));
    const resource = await client.readResource({ uri: "reactive-agents-docs://docs/guides/tools/mcp-tools" });
    const resourceText = (resource.contents[0] as { text?: string } | undefined)?.text ?? "";
    check("resource Source", sourceLine(resourceText));
    expect(bad).toEqual([]);
    expect(seen).toBeGreaterThan(10);
    // A search hit inside a section keeps its anchor after the parameter.
    const anchored = (
      (await call("search_docs", { query: "memory tiers", limit: 20 })).structuredContent as { results: { url?: string }[] }
    ).results.filter((h) => h.url?.includes("#"));
    for (const h of anchored) expect(h.url).toMatch(/\/\?utm_source=docs-mcp#[^?#]+$/);
    // The version tool links the docs site.
    expect((await call("version")).structuredContent).toMatchObject({ docsUrl: "https://docs.reactiveagents.dev/?utm_source=docs-mcp" });
  });

  test("page bodies are returned as written: the server does not rewrite links inside them", async () => {
    const doc = bundle.docs.find((d) => d.body.includes("](https://docs.reactiveagents.dev/"));
    expect(doc).toBeDefined();
    if (doc === undefined) return;
    const served = textOf(await call("get_doc", { path: doc.path }));
    expect(served.endsWith(doc.body)).toBe(true);
    expect(doc.body).not.toContain("utm_source=docs-mcp");
  });

  test("search_docs honours kind and limit; no-match is a normal result", async () => {
    const r = await call("search_docs", { query: "streaming", kind: "examples", limit: 2 });
    const { results } = r.structuredContent as { results: { kind: string }[] };
    expect(results.length).toBe(2);
    expect(results.every((h) => h.kind === "examples")).toBe(true);
    const none = await call("search_docs", { query: "zzqqxxnotaword" });
    expect(none.isError).toBeFalsy();
    expect(textOf(none)).toContain("No results");
  });

  test("get_doc returns the page as markdown, by route or URL, and one section on request", async () => {
    const page = await call("get_doc", { path: "guides/tools/mcp-tools" });
    expect(page.isError).toBeFalsy();
    expect(textOf(page)).toStartWith("# MCP tools");
    expect(textOf(page)).toContain(".withMCP(");
    const byUrl = await call("get_doc", { path: "https://docs.reactiveagents.dev/guides/tools/mcp-tools/" });
    expect(textOf(byUrl)).toBe(textOf(page));
    // A URL the server handed out (with the attribution parameter, with or without an anchor) is accepted back.
    const byAttributed = await call("get_doc", { path: "https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=docs-mcp" });
    expect(textOf(byAttributed)).toBe(textOf(page));
    const byAttributedAnchor = await call("get_doc", {
      path: "https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=docs-mcp#transports",
    });
    expect(byAttributedAnchor.isError).toBeFalsy();
    expect(textOf(byAttributedAnchor)).toContain("## Transports");
    const section = await call("get_doc", { path: "guides/tools/mcp-tools", section: "Transports" });
    expect(textOf(section)).toContain("## Transports");
    expect(textOf(section)).not.toContain("## stdio Transport");
    expect(textOf(section).length).toBeLessThan(textOf(page).length);
  });

  test("get_doc states the page's kind and group under the Source line", async () => {
    const lines = textOf(await call("get_doc", { path: "guides/tools/mcp-tools" })).split("\n");
    const at = lines.findIndex((l) => l.startsWith("Source: "));
    expect(lines[at + 1]).toBe("Kind: how-to | Build > Tools");
    const mixed = bundle.docs.find((d) => d.mixed && d.subgroup === "" && !d.releaseNote);
    expect(textOf(await call("get_doc", { path: mixed?.path ?? "" }))).toContain(`Kind: ${mixed?.docType}, mixed | ${mixed?.group}`);
    // One section of a page carries the same header.
    expect(textOf(await call("get_doc", { path: "guides/tools/mcp-tools", section: "Transports" }))).toContain("Kind: how-to | Build > Tools");
    // The home page is outside the sidebar: a kind, no group.
    expect(textOf(await call("get_doc", { path: "index" }))).toMatch(/\nKind: explanation\n/);
  });

  test("a reference page written as an entry list comes back as plain markdown, and each entry is a section", async () => {
    const page = textOf(await call("get_doc", { path: "reference/cli/serve" }));
    expect(page).toContain("Kind: reference | Reference");
    expect(page).not.toContain("<div");
    expect(page).not.toContain("api-entries");
    expect(page).toContain("#### `--agent <file>`");
    // Depth-4 entry headings are in the headings index and work as `section`, by text or by anchor.
    const serve = bundle.docs.find((d) => d.path === "reference/cli/serve");
    expect(serve?.headings.find((h) => h.text === "--agent <file>")).toEqual({ depth: 4, text: "--agent <file>", anchor: "--agent-file" });
    for (const section of ["--agent <file>", "#--agent-file", "`--agent <file>`"]) {
      const entry = await call("get_doc", { path: "reference/cli/serve", section });
      expect({ section, isError: entry.isError === true }).toEqual({ section, isError: false });
      expect(textOf(entry)).toContain("#### `--agent <file>`");
      // One entry, not the rest of the list.
      expect(textOf(entry).match(/^#### /gm)?.length).toBe(1);
      expect(textOf(entry).length).toBeLessThan(page.length / 2);
    }
    const builder = bundle.docs.find((d) => d.path === "reference/builder-api/safety-and-quality");
    const guardrails = builder?.headings.find((h) => h.depth === 4 && h.text.startsWith("withGuardrails"));
    expect(guardrails).toBeDefined();
    const entry = textOf(await call("get_doc", { path: "reference/builder-api/safety-and-quality", section: guardrails?.text ?? "" }));
    expect(entry).toContain("withGuardrails");
    expect(entry.match(/^#### /gm)?.length).toBe(1);
    // A search for the API name lands on that entry's anchor.
    const hit = ((await call("search_docs", { query: "withGuardrails", docType: "reference" })).structuredContent as { results: { id: string; url?: string }[] })
      .results.find((h) => h.id === "reference/builder-api/safety-and-quality");
    expect(hit?.url).toContain(`#${guardrails?.anchor}`);
  });

  test("a page built from components (tabs, cards, asides) comes back with their text and no tags", async () => {
    for (const path of ["guides/quickstart", "guides/installation", "guides/tools/mcp-tools", "reference/cheatsheet"]) {
      const page = textOf(await call("get_doc", { path }));
      const prose = page
        .replace(/^(`{3,}|~{3,})[\s\S]*?^\1\s*$/gm, "")
        .replace(/`[^`\n]*`/g, "");
      expect({ path, tags: prose.match(/<\/?[A-Z][\w.]*[^<>]*>/g) ?? [] }).toEqual({ path, tags: [] });
      expect(page).not.toContain("@astrojs/starlight");
    }
    // Tab labels survive as bold lead-ins, so the two variants of a snippet stay told apart.
    expect(textOf(await call("get_doc", { path: "guides/installation" }))).toMatch(/\*\*[^*\n]+:\*\*\n/);
  });

  test("list_docs with no argument lists every group with its overview and page counts per kind", async () => {
    const r = await call("list_docs");
    expect(r.isError).toBeFalsy();
    const { groups } = r.structuredContent as {
      groups: { group: string; overview: string | null; pages: number; kinds: Record<string, number>; releaseNotes?: number }[];
    };
    expect(groups.map((g) => g.group)).toEqual([...bundle.groups]);
    expect(groups.length).toBe(13);
    expect(groups[0]).toMatchObject({ group: "Get Started", overview: "guides/introduction" });
    for (const g of groups) {
      expect(g.overview).not.toBeNull();
      expect(Object.keys(g.kinds).sort()).toEqual([...DOC_TYPES].sort());
      expect(Object.values(g.kinds).reduce((a, b) => a + b, 0)).toBe(g.pages);
    }
    expect(groups.reduce((n, g) => n + g.pages, 0)).toBe(bundle.docs.filter((d) => d.group !== "").length);
    // Reference pages sit in Reference, plus the release notes under Help & More.
    expect(groups.filter((g) => (g.kinds["reference"] ?? 0) > 0).map((g) => g.group).sort()).toEqual(["Help & More", "Reference"]);
    expect(groups.find((g) => g.group === "Help & More")?.releaseNotes).toBe(bundle.docs.filter((d) => d.releaseNote).length);
    // Small enough to read whole: one line per group.
    expect(textOf(r).length).toBeLessThan(2500);
    expect(textOf(r)).toContain('get_doc("guides/introduction")');
  });

  test("list_docs with a group lists its pages in sidebar order with kind and a one-line description", async () => {
    const r = await call("list_docs", { group: "Get Started" });
    const { pages, group } = r.structuredContent as {
      group: string;
      pages: { path: string; title: string; docType: string; overview?: boolean; group: string; description: string }[];
    };
    expect(group).toBe("Get Started");
    expect(pages.slice(0, 4).map((p) => p.path)).toEqual(["guides/introduction", "guides/installation", "guides/quickstart", "guides/your-first-agent"]);
    expect(pages[0]?.overview).toBe(true);
    expect(pages.map((p) => p.path)).toEqual(
      bundle.docs
        .filter((d) => d.group === "Get Started")
        .sort((a, b) => a.position - b.position)
        .map((d) => d.path),
    );
    for (const p of pages) {
      expect((DOC_TYPES as readonly string[]).includes(p.docType)).toBe(true);
      expect(p.description.length).toBeLessThanOrEqual(160);
      expect(p.description).not.toContain("\n");
    }
    expect(textOf(r)).toContain('1. [explanation, overview] ');
    expect(textOf(r)).toContain('-> get_doc("guides/quickstart")');
    // The largest group still fits a small answer, and carries no page bodies.
    const largest = [...bundle.groups].sort((a, b) => bundle.docs.filter((d) => d.group === b).length - bundle.docs.filter((d) => d.group === a).length)[0];
    expect(textOf(await call("list_docs", { group: largest ?? "" })).length).toBeLessThan(9000);
    // Names match loosely; a sub-group shows as a heading line.
    for (const name of ["get started", "Reasoning and Harness", "safety & control", "cookbook", "Cortex"]) {
      const loose = await call("list_docs", { group: name });
      expect({ name, isError: loose.isError === true }).toEqual({ name, isError: false });
    }
    expect(textOf(await call("list_docs", { group: "Build" }))).toContain("Build > Tools:");
  });

  test("list_docs with docType lists every page of one kind; an unknown group is a not_found that names the groups", async () => {
    const tutorials = (await call("list_docs", { docType: "tutorial" })).structuredContent as { pages: { path: string; docType: string }[] };
    expect(tutorials.pages.map((p) => p.path).sort()).toEqual(
      bundle.docs
        .filter((d) => d.docType === "tutorial")
        .map((d) => d.path)
        .sort(),
    );
    expect(tutorials.pages.map((p) => p.path)).toContain("guides/quickstart");
    const notes = (await call("list_docs", { docType: "release-notes" })).structuredContent as { pages: { releaseNote?: boolean }[] };
    expect(notes.pages.length).toBe(bundle.docs.filter((d) => d.releaseNote).length);
    expect(notes.pages.every((p) => p.releaseNote === true)).toBe(true);
    const reference = (await call("list_docs", { docType: "reference" })).structuredContent as { pages: { releaseNote?: boolean; group: string }[] };
    expect(reference.pages.some((p) => p.releaseNote === true)).toBe(false);
    const both = (await call("list_docs", { group: "Build", docType: "how-to" })).structuredContent as { pages: { docType: string; group: string }[] };
    expect(both.pages.length).toBeGreaterThan(0);
    expect(both.pages.every((p) => p.docType === "how-to" && p.group.startsWith("Build"))).toBe(true);
    const missing = await call("list_docs", { group: "No Such Group" });
    expect(missing.isError).toBe(true);
    expect((missing.structuredContent as { error: { code: string } }).error.code).toBe("not_found");
    expect(textOf(missing)).toContain("Get Started | Build");
    expect(((await call("list_docs", { docType: "guide" })).structuredContent as { error: { code: string } }).error.code).toBe("invalid_params");
  });

  test("the instructions name the four kinds and say when to browse and when to search", () => {
    const instructions = client.getInstructions() ?? "";
    for (const kind of DOC_TYPES) expect(instructions).toContain(`${kind}:`);
    expect(instructions).toContain("list_docs");
    expect(instructions).toContain("docType");
  });

  test("get_doc for an unknown path is a typed not_found tool error with suggestions, not a crash", async () => {
    const r = await call("get_doc", { path: "guides/mcp-tool" });
    expect(r.isError).toBe(true);
    const { error } = r.structuredContent as { error: { code: string; suggestions: string[] } };
    expect(error.code).toBe("not_found");
    expect(error.suggestions.length).toBeGreaterThan(0);
    const missingSection = await call("get_doc", { path: "guides/quickstart", section: "No Such Heading" });
    expect(missingSection.isError).toBe(true);
    // The server still answers after errors.
    expect((await call("version")).isError).toBeFalsy();
  });

  test("bad arguments are invalid_params tool errors", async () => {
    const r = await call("search_docs", { query: "" });
    expect(r.isError).toBe(true);
    expect((r.structuredContent as { error: { code: string } }).error.code).toBe("invalid_params");
    const badLimit = await call("search_docs", { query: "memory", limit: 99 });
    expect(badLimit.isError).toBe(true);
  });

  test("an unknown tool is an MCP protocol error", async () => {
    await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toThrow(/Unknown tool/);
  });

  test("list_skills and get_skill return a real skill body", async () => {
    const list = await call("list_skills");
    const { skills } = list.structuredContent as { skills: { name: string }[] };
    expect(skills.map((s) => s.name)).toContain("mcp-tool-integration");
    const skill = await call("get_skill", { name: "mcp-tool-integration" });
    expect(skill.isError).toBeFalsy();
    expect(textOf(skill)).toContain("# MCP Tool Integration");
    expect(textOf(skill)).not.toContain("compatibility:");
    const missing = await call("get_skill", { name: "no-such-skill" });
    expect(missing.isError).toBe(true);
  });

  test("list_examples and get_example", async () => {
    const all = await call("list_examples");
    const { examples } = all.structuredContent as { examples: { path: string }[] };
    expect(examples.length).toBe(bundle.examples.length);
    const ranked = await call("list_examples", { query: "mcp filesystem" });
    const top = (ranked.structuredContent as { examples: { path: string }[] }).examples[0]?.path ?? "";
    expect(top).toContain("mcp");
    const ex = await call("get_example", { path: "apps/examples/src/tools/06-mcp-filesystem" });
    expect(ex.isError).toBeFalsy();
    expect(textOf(ex)).toContain("```ts");
    expect(textOf(ex)).toContain("ReactiveAgents");
    expect((await call("get_example", { path: "nope.ts" })).isError).toBe(true);
  });

  test("version reports the bundled version and counts", async () => {
    const r = await call("version");
    expect(r.structuredContent).toMatchObject({
      version: "0.0.0-test",
      docs: bundle.docs.length,
      skills: bundle.skills.length,
      examples: bundle.examples.length,
    });
  });

  test("docs and skills are MCP resources", async () => {
    const { resources } = await client.listResources();
    expect(resources.length).toBe(bundle.docs.length + bundle.skills.length);
    const doc = await client.readResource({ uri: "reactive-agents-docs://docs/guides/tools/mcp-tools" });
    expect(doc.contents[0]?.mimeType).toBe("text/markdown");
    expect(JSON.stringify(doc.contents[0])).toContain("withMCP");
    const skill = await client.readResource({ uri: "reactive-agents-docs://skills/tool-creation" });
    expect(JSON.stringify(skill.contents[0])).toContain("defineTool");
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("reactive-agents-docs://docs/{+path}");
    await expect(client.readResource({ uri: "reactive-agents-docs://docs/nope" })).rejects.toThrow(/Resource not found/);
  });
});

describe("the long-page note on a page whose body carries its own h1", () => {
  /** A page over the long-page limit: one `#` title, three `##` sections, one `###` inside the second. */
  const filler = "Filler sentence for a long page. ".repeat(250);
  const body = ["# Fixture Reference", "", "Intro.", "", "## Alpha", "", filler, "", "## Beta", "", filler, "", "### Beta detail", "", "Detail.", "", "## Gamma", "", filler].join("\n");
  let fixtureClient: Client;

  const get = async (args: Record<string, unknown>): Promise<CallToolResult> => (await fixtureClient.callTool({ name: "get_doc", arguments: args })) as CallToolResult;

  beforeAll(async () => {
    const template = bundle.docs[0];
    if (template === undefined) throw new Error("no docs");
    const page = { ...template, path: "fixture/long-page", title: "Fixture Reference", body, headings: extractHeadings(body) };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    fixtureClient = new Client({ name: "docs-mcp-long-page-test", version: "0.0.0" });
    await Promise.all([createDocsServer({ ...bundle, docs: [...bundle.docs, page] }).connect(serverSide), fixtureClient.connect(clientSide)]);
  });

  afterAll(async () => {
    await fixtureClient.close();
  });

  test("lists the h2 sections, not the lone h1, and each listed name resolves as `section`", async () => {
    expect(body.length).toBeGreaterThan(20_000);
    const whole = textOf(await get({ path: "fixture/long-page" }));
    expect(whole).toContain(body);
    expect(whole).toContain(`Long page (${body.length} characters). To read one part, call get_doc with \`section\`: Alpha | Beta | Gamma\n`);
    for (const section of ["Alpha", "Beta", "Gamma"]) {
      const part = await get({ path: "fixture/long-page", section });
      expect({ section, isError: part.isError === true }).toEqual({ section, isError: false });
      expect(textOf(part)).toContain(`## ${section}`);
      expect(textOf(part)).not.toContain("Long page (");
      expect(textOf(part).length).toBeLessThan(body.length);
    }
    expect(textOf(await get({ path: "fixture/long-page", section: "Beta" }))).toContain("### Beta detail");
  });
});
