import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { collectContent } from "../src/build/collect.js";
import type { ContentBundle } from "../src/content.js";
import { parseContentBundle } from "../src/content.js";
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
  const collected = collectContent(REPO_ROOT, "0.0.0-test");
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
    expect(parseContentBundle({ format: 2 })._tag).toBe("ContentError");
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
