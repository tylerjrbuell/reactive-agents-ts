import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { collectContent, collectExamples, exampleExclusion } from "../src/build/collect.js";
import { DOC_TYPES, type ContentBundle } from "../src/content.js";
import { asksForReleaseNotes, buildSearchIndex, intentOf, search } from "../src/search.js";
import { createDocsServer } from "../src/server.js";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const EXAMPLES_DIR = resolve(REPO_ROOT, "apps/examples/src");

/**
 * What a coding agent asks while building with Reactive Agents, and what must come back.
 * `top3`: at least one of these ids is in the first three `search_docs` results (all kinds).
 * `example`: at least one of these paths is the FIRST `list_examples` result for the same query.
 */
const QUERIES: readonly { readonly query: string; readonly top3: readonly string[]; readonly example?: readonly string[] }[] = [
  { query: "create a custom tool", top3: ["guides/tools/custom-tools"] },
  { query: "withMCP", top3: ["guides/tools/mcp-tools"], example: ["tools/06-mcp-filesystem.ts", "tools/07-mcp-github.ts"] },
  { query: "human approval before running a tool", top3: ["guides/durable-hitl"], example: ["advanced/durable-hitl.ts"] },
  { query: "use Ollama without an API key", top3: ["guides/local-models", "cookbook/local-agent-ollama"] },
  {
    query: "stream tokens to a React component",
    top3: ["cookbook/nextjs-ai-agent", "features/frontend-and-ui"],
    example: ["integrations/25-nextjs-streaming.md"],
  },
  { query: "structured output", top3: ["guides/structured-output"], example: ["foundations/09-structured-output.ts"] },
  { query: "durable run resume after crash", top3: ["guides/durable-execution"], example: ["demos/durable-resume.ts"] },
  { query: "agent memory across sessions", top3: ["guides/memory"] },
  { query: "cost budget limit", top3: ["features/cost-tracking"], example: ["advanced/cost-governance.ts", "advanced/14-cost-tracking.ts"] },
  { query: "guardrails prompt injection", top3: ["guides/guardrails"], example: ["trust/12-guardrails.ts"] },
  { query: "serve an agent over MCP", top3: ["guides/serve-over-mcp"] },
  { query: "agent file yaml", top3: ["reference/agent-file"] },
  { query: "rax run flags", top3: ["reference/cli/run"] },
  { query: "diagnose a failed run", top3: ["reference/cli/diagnose"], example: ["advanced/diagnose-probe.ts"] },
  { query: "sub-agents delegate", top3: ["guides/sub-agents"], example: ["multi-agent/10-dynamic-spawning.ts"] },
  // Typo tolerance: an unknown word falls back to the closest indexed word.
  { query: "strem tokens", top3: ["cookbook/streaming-responses", "features/streaming"], example: ["streaming/23-token-streaming.ts"] },
];

/**
 * Kind-aware ranking: the wording of a question says which kind of page fits, and that kind comes first.
 * `docType`: the Diátaxis kind of the FIRST `search_docs` result (all content kinds searched).
 * `top`: when set, the first result is this page.
 */
const KIND_QUERIES: readonly { readonly query: string; readonly docType: string; readonly top?: string }[] = [
  // "how do I / how to / add / connect": a how-to guide.
  { query: "how do I add approval", docType: "how-to", top: "guides/durable-hitl" },
  { query: "how to connect an MCP server", docType: "how-to" },
  { query: "how do I add guardrails", docType: "how-to", top: "guides/guardrails" },
  { query: "how do I stream tokens", docType: "how-to" },
  // A bare API name or flag: the reference page.
  { query: ".withReasoning()", docType: "reference", top: "reference/builder-api/reasoning-and-tools" },
  { query: "withTools", docType: "reference", top: "reference/builder-api/reasoning-and-tools" },
  { query: "rax run --provider", docType: "reference" },
  // "what is / how does ... work / difference": an explanation.
  { query: "what is the harness", docType: "explanation" },
  { query: "how does the kernel work", docType: "explanation" },
  { query: "difference between reasoning strategies", docType: "explanation" },
  // "getting started / first / tutorial / walkthrough": a tutorial.
  { query: "getting started", docType: "tutorial", top: "guides/quickstart" },
  { query: "first agent tutorial", docType: "tutorial", top: "guides/your-first-agent" },
  { query: "walkthrough build an agent", docType: "tutorial" },
];

/** Queries with nothing in the bundle that answers them. */
const NO_MATCH = ["quantum banana spreadsheet", "kubernetes helm chart", "zzqqxxnotaword"] as const;

/** The classes of file that must never be offered as an example (see `exampleExclusion`). */
const EXCLUDED_CLASS: readonly { readonly name: string; readonly test: (path: string, title: string, source: string) => boolean }[] = [
  { name: "test file", test: (p) => /\.test\.ts$/.test(p) },
  { name: "README", test: (p) => /(^|\/)README\.md$/i.test(p) },
  { name: "sub-module of a multi-file demo", test: (p) => p.startsWith("demos/island-sim/") && p !== "demos/island-sim/index.ts" },
  { name: "expected-failure example", test: (_p, title, source) => /xfail|aspirational/i.test(title) || source.includes("GAP STATEMENT") },
];

interface Hit {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly score: number;
  readonly docType?: string;
  readonly mixed?: boolean;
  readonly releaseNote?: boolean;
  readonly group?: string;
}
interface ExampleRow {
  readonly path: string;
  readonly title: string;
  readonly summary?: string;
}

let bundle: ContentBundle;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  const r = await client.callTool({ name, arguments: args });
  // The SDK types callTool's result loosely (it also covers the legacy toolResult shape).
  return r as CallToolResult;
}

const searchDocs = async (query: string, limit = 10): Promise<readonly Hit[]> =>
  ((await call("search_docs", { query, limit })).structuredContent as { results: Hit[] }).results;

const listExamples = async (query?: string): Promise<readonly ExampleRow[]> =>
  ((await call("list_examples", query === undefined ? {} : { query })).structuredContent as { examples: ExampleRow[] }).examples;

beforeAll(async () => {
  const collected = await collectContent(REPO_ROOT, "0.0.0-test");
  if ("_tag" in collected) throw new Error(collected.message);
  bundle = collected;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "docs-mcp-queries-test", version: "0.0.0" });
  await Promise.all([createDocsServer(bundle).connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client.close();
});

describe("coding-agent query table", () => {
  for (const q of QUERIES) {
    test(`search_docs("${q.query}") has the expected page in the top 3`, async () => {
      const top3 = (await searchDocs(q.query)).slice(0, 3).map((h) => h.id);
      expect(top3.some((id) => q.top3.includes(id))).toBe(true);
    });
    const { example } = q;
    if (example === undefined) continue;
    test(`list_examples("${q.query}") puts the expected example first`, async () => {
      const first = (await listExamples(q.query))[0]?.path ?? "(none)";
      expect(example).toContain(first);
    });
  }
});

describe("kind-aware ranking", () => {
  for (const q of KIND_QUERIES) {
    test(`search_docs("${q.query}") puts a ${q.docType} page first`, async () => {
      const first = (await searchDocs(q.query))[0];
      expect({ id: first?.id, kind: first?.kind, docType: first?.docType }).toMatchObject({ kind: "docs", docType: q.docType });
      if (q.top !== undefined) expect(first?.id).toBe(q.top);
    });
  }

  test("intentOf reads the kind a query is after from its wording, and nothing from plain topic words", () => {
    const kindOf = (q: string): string | undefined => intentOf(q)?.docType;
    expect(["how do I add approval", "how to deploy", "set up memory", "connect an MCP server", "configure the gateway"].map(kindOf)).toEqual(
      Array.from({ length: 5 }, () => "how-to"),
    );
    expect(["withMCP", ".withTools()", "maxIterations", "rax run --provider", "AgentResult", "agent.run()", "rax serve flags"].map(kindOf)).toEqual(
      Array.from({ length: 7 }, () => "reference"),
    );
    expect(["what is the harness", "why durable execution", "how does the kernel work", "difference between strategies", "kernel concept"].map(kindOf)).toEqual(
      Array.from({ length: 5 }, () => "explanation"),
    );
    expect(["getting started", "my first agent", "memory tutorial", "walkthrough"].map(kindOf)).toEqual(Array.from({ length: 4 }, () => "tutorial"));
    // An intent phrase wins over an API name in the same question: the caller wants steps, not the signature.
    expect(kindOf("how do I use withMCP")).toBe("how-to");
    expect(["memory", "streaming", "cost budget limit", "Ollama without an API key", "durable run resume after crash"].map(kindOf)).toEqual(
      Array.from({ length: 5 }, () => undefined),
    );
  });

  test("only a leading explanation question is a strong intent", () => {
    expect(intentOf("what is the harness")?.strong).toBe(true);
    expect(intentOf("why durable execution")?.strong).toBe(true);
    expect(intentOf("how does the kernel work")?.strong).toBeUndefined();
    expect(intentOf("difference between strategies")?.strong).toBeUndefined();
  });

  test("explanation queries rank guides/reasoning-and-harness above features/harness-control by at least 20% (real bundle)", () => {
    const index = buildSearchIndex(bundle);
    for (const q of ["what is the harness", "what is the catalyst harness"]) {
      const hits = search(index, q, { limit: 50 });
      expect({ q, docType: hits[0]?.docType }).toEqual({ q, docType: "explanation" });
      if (q === "what is the harness") expect(hits[0]?.id).toBe("guides/reasoning-and-harness");
      const bestOther = hits.find((h) => h.docType !== "explanation");
      if (bestOther !== undefined) {
        expect((hits[0]?.score ?? 0) / bestOther.score).toBeGreaterThanOrEqual(1.2);
      }
      const all = search(index, q, { limit: 50, loose: true });
      const explanation = all.find((h) => h.id === "guides/reasoning-and-harness");
      const howTo = all.find((h) => h.id === "features/harness-control");
      expect(explanation).toBeDefined();
      expect(howTo).toBeDefined();
      expect((explanation?.score ?? 0) / (howTo?.score ?? Infinity)).toBeGreaterThanOrEqual(1.2);
    }
  });

  test("a mixed how-to page with multiple Catalyst Harness headings cannot overtake or crowd the explanation page (synthetic bundle)", () => {
    const page = (
      path: string,
      title: string,
      docType: "explanation" | "how-to",
      headings: string[],
      body: string,
      mixed = false,
    ) => ({
      path,
      title,
      description: "",
      url: `https://example.test/${path}`,
      headings: headings.map((text) => ({ depth: 2, text, anchor: text.toLowerCase().replace(/\s+/g, "-") })),
      body,
      docType,
      mixed,
      releaseNote: false,
      group: "Build",
      subgroup: "",
      position: 1,
      overview: false,
    });
    const synthetic: ContentBundle = {
      format: 2,
      version: "0.0.0-test",
      docsBaseUrl: "https://example.test",
      groups: ["Build"],
      docs: [
        page(
          "concepts/reasoning-and-harness",
          "Reasoning & the Catalyst Harness",
          "explanation",
          ["Why a harness"],
          "The Catalyst Harness governs model work in a run. It decides what the model sees and when a run ends.",
        ),
        page(
          "features/harness-control",
          "Catalyst Harness Control",
          "how-to",
          ["Catalyst Harness", "Configure the Catalyst Harness", "Catalyst Harness limits"],
          "Configure the Catalyst Harness limit on each run. The Catalyst Harness reads the limit, applies the Catalyst Harness policy, and logs each Catalyst Harness check.",
          true,
        ),
      ],
      skills: [],
      examples: [],
    };
    const index = buildSearchIndex(synthetic);
    for (const q of ["what is the harness", "what is the catalyst harness"]) {
      const boosted = search(index, q, { limit: 50, loose: true });
      expect(boosted.map((h) => h.id)).toEqual(["concepts/reasoning-and-harness", "features/harness-control"]);
      expect((boosted[0]?.score ?? 0) / (boosted[1]?.score ?? Infinity)).toBeGreaterThanOrEqual(1.2);
      // Strong explanation queries do not award INTENT_BOOST_SECOND to mixed non-explanation pages.
      const raw = search(index, q, { limit: 50, loose: true, intentBoost: false });
      const boostedHowTo = boosted.find((h) => h.id === "features/harness-control")?.score ?? 0;
      const rawHowTo = raw.find((h) => h.id === "features/harness-control")?.score ?? 0;
      expect(boostedHowTo).toBe(rawHowTo);
    }
  });

  test("a how-to page with a matching heading and repeated mentions cannot overtake the explanation page (synthetic bundle)", () => {
    const page = (path: string, title: string, docType: "explanation" | "how-to", headings: string[], body: string) => ({
      path,
      title,
      description: "",
      url: `https://example.test/${path}`,
      headings: headings.map((text) => ({ depth: 2, text, anchor: text.toLowerCase().replace(/\s+/g, "-") })),
      body,
      docType,
      mixed: false,
      releaseNote: false,
      group: "Build",
      subgroup: "",
      position: 1,
      overview: false,
    });
    const synthetic: ContentBundle = {
      format: 2,
      version: "0.0.0-test",
      docsBaseUrl: "https://example.test",
      groups: ["Build"],
      docs: [
        page("concepts/the-harness", "The harness", "explanation", ["Why a harness"], "The harness governs model work in a run. It decides what the model sees and when a run ends."),
        page(
          "guides/tune-run-limits",
          "Tune the harness limits",
          "how-to",
          ["Set a limit", "Harness"],
          "What is the harness limit? Open the config. The harness reads the limit on each run. Change the harness limit, then restart. The harness applies it at once. Check the harness log. The harness prints each limit.",
        ),
      ],
      skills: [],
      examples: [],
    };
    const index = buildSearchIndex(synthetic);
    const q = "what is the harness";
    const boosted = search(index, q, { limit: 50, loose: true });
    expect(boosted.map((h) => h.id)).toEqual(["concepts/the-harness", "guides/tune-run-limits"]);
    expect((boosted[0]?.score ?? 0) / (boosted[1]?.score ?? Infinity)).toBeGreaterThan(1.15);
    // Without the boost the two pages are a near-tie on text alone (within 5%): the boost, not the text match, decides.
    const raw = search(index, q, { limit: 50, loose: true, intentBoost: false });
    const rawScore = (id: string): number => raw.find((h) => h.id === id)?.score ?? 0;
    expect(rawScore("guides/tune-run-limits") / rawScore("concepts/the-harness")).toBeGreaterThanOrEqual(0.95);
  });

  test("search_docs reports the intent it ranked with", async () => {
    const intentFor = async (query: string): Promise<unknown> => ((await call("search_docs", { query })).structuredContent as { intent: unknown }).intent;
    expect(await intentFor("how do I add approval")).toBe("how-to");
    expect(await intentFor("memory")).toBeNull();
  });

  test("the boost is bounded: it reorders near-ties and never lifts a weak match over a strong one", () => {
    const index = buildSearchIndex(bundle);
    const typeOf = new Map(bundle.docs.map((d) => [d.path, d.docType]));
    for (const { query } of KIND_QUERIES) {
      const intent = intentOf(query);
      expect(intent).toBeDefined();
      const raw = new Map(search(index, query, { limit: 50, intentBoost: false }).map((h) => [h.id, h.score]));
      for (const h of search(index, query, { limit: 50 })) {
        const before = raw.get(h.id);
        if (before === undefined) continue;
        // Scores are rounded to 2 decimals, so allow that much slack.
        const ratio = h.score / before;
        const own = intent?.strong === true ? 1.3 : 1.15;
        const max = h.kind === "docs" && typeOf.get(h.id) === intent?.docType ? own : h.kind === "docs" ? 1.07 : 1;
        expect({ query, id: h.id, ok: ratio >= 0.99 && ratio <= max + 0.01 }).toEqual({ query, id: h.id, ok: true });
      }
    }
    // A bare API name is a reference question, but the guide named for it leads the reference page by more
    // than the boost: the guide stays first and the reference page moves up without passing it.
    const ids = search(index, "withGuardrails", { limit: 5 }).map((h) => h.id);
    expect(ids[0]).toBe("guides/guardrails");
    expect(ids).toContain("reference/builder-api/safety-and-quality");
    // No intent, no boost: the ranking is the plain text ranking.
    expect(search(index, "memory", { limit: 10 })).toEqual(search(index, "memory", { limit: 10, intentBoost: false }));
  });

  for (const docType of DOC_TYPES) {
    test(`search_docs with docType "${docType}" returns only ${docType} pages`, async () => {
      const seen: Hit[] = [];
      for (const query of ["memory", "tools", "how do I add approval", "withMCP", "getting started", "what is the harness"]) {
        const r = await call("search_docs", { query, limit: 20, docType });
        expect(r.isError).toBeFalsy();
        seen.push(...(r.structuredContent as { results: Hit[] }).results);
      }
      expect(seen.length).toBeGreaterThan(5);
      expect(seen.filter((h) => h.kind !== "docs" || h.docType !== docType).map((h) => `${h.id} (${h.kind}, ${h.docType ?? "-"})`)).toEqual([]);
      // Each hit also names its sidebar group (the home page has none), and the text row states the kind.
      expect(seen.filter((h) => (h.group ?? "") === "" && h.id !== "index").map((h) => h.id)).toEqual([]);
      const row = (await call("search_docs", { query: "memory", docType })).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      expect(row).toContain(`[docs: ${docType}`);
    });
  }

  test("docType is validated, and does not combine with a non-docs kind", async () => {
    const code = (r: CallToolResult): string | undefined => (r.structuredContent as { error?: { code?: string } } | undefined)?.error?.code;
    expect(code(await call("search_docs", { query: "memory", docType: "guide" }))).toBe("invalid_params");
    expect(code(await call("search_docs", { query: "memory", docType: "how-to", kind: "skills" }))).toBe("invalid_params");
    expect((await call("search_docs", { query: "memory", docType: "how-to", kind: "docs" })).isError).toBeFalsy();
  });
});

describe("release notes stay out of results unless asked for", () => {
  const notesIn = (hits: readonly Hit[]): string[] => hits.filter((h) => h.releaseNote === true || h.id.startsWith("guides/whats-new")).map((h) => h.id);

  test("no table query returns a release-notes page", async () => {
    for (const { query } of [...QUERIES, ...KIND_QUERIES]) expect({ query, notes: notesIn(await searchDocs(query, 20)) }).toEqual({ query, notes: [] });
    // These two returned release notes in the top 5 before the rule.
    expect(notesIn(await searchDocs("how does the kernel work", 20))).toEqual([]);
    expect(notesIn(await searchDocs("why durable execution", 20))).toEqual([]);
  });

  test("a query that names a version, a release, the changelog, what's new, breaking changes or an upgrade gets them", async () => {
    for (const query of ["what changed in 0.19", "v0.19 release", "changelog", "what's new", "breaking changes", "upgrade from 0.18"]) {
      expect(asksForReleaseNotes(query)).toBe(true);
      expect({ query, found: notesIn(await searchDocs(query, 20)).length > 0 }).toEqual({ query, found: true });
    }
    expect((await searchDocs("what is new in 0.19"))[0]?.id).toBe("guides/whats-new/v0-19");
    for (const query of ["durable run resume after crash", "how does the kernel work", "memory"]) expect(asksForReleaseNotes(query)).toBe(false);
  });

  test('docType "release-notes" returns only release notes, for any query; the reference filter leaves them out', async () => {
    const only = ((await call("search_docs", { query: "durable execution", limit: 20, docType: "release-notes" })).structuredContent as { results: Hit[] }).results;
    expect(only.length).toBeGreaterThan(0);
    expect(only.filter((h) => h.releaseNote !== true).map((h) => h.id)).toEqual([]);
    expect(only.every((h) => h.docType === "reference")).toBe(true);
    const reference = ((await call("search_docs", { query: "durable execution", limit: 20, docType: "reference" })).structuredContent as { results: Hit[] }).results;
    expect(notesIn(reference)).toEqual([]);
  });

  test("get_doc still serves a release-notes page, and a mistyped path still suggests one", async () => {
    const page = await call("get_doc", { path: "guides/whats-new/v0-19" });
    expect(page.isError).toBeFalsy();
    expect(page.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")).toContain("Kind: reference, release notes | Help & More");
    const missing = await call("get_doc", { path: "guides/whats-new/v0-19-detail" });
    expect((missing.structuredContent as { error: { suggestions: string[] } }).error.suggestions.some((s) => s.startsWith("guides/whats-new"))).toBe(true);
  });
});

describe("example index holds only runnable, user-facing entry files", () => {
  test("no indexed example is a test file, a README, a demo sub-module or an expected-failure example", () => {
    for (const cls of EXCLUDED_CLASS) {
      const offenders = bundle.examples.filter((e) => cls.test(e.path, e.title, e.source)).map((e) => e.path);
      expect({ class: cls.name, offenders }).toEqual({ class: cls.name, offenders: [] });
    }
  });

  test("every indexed example has a summary", () => {
    expect(bundle.examples.filter((e) => e.summary.trim() === "").map((e) => e.path)).toEqual([]);
  });

  test("every example the runner registry marks expectsFail lives outside the indexed folder", () => {
    // apps/examples/index.ts is the runner; `expectsFail: true` marks a file that documents a missing feature.
    // Those files live in apps/examples/internal/, which the index never reads (it reads apps/examples/src).
    const registry = readFileSync(resolve(REPO_ROOT, "apps/examples/index.ts"), "utf8");
    const expectsFail = [...registry.matchAll(/path:\s*'\.\/([^']+)',\s*\n\s*expectsFail:\s*true/g)].map((m) => m[1] ?? "");
    expect(expectsFail.length).toBeGreaterThan(0);
    expect(expectsFail.filter((p) => !p.startsWith("internal/expected-failure/"))).toEqual([]);
    expect(expectsFail.filter((p) => !existsSync(resolve(REPO_ROOT, "apps/examples", p)))).toEqual([]);
    const indexedNames = new Set(bundle.examples.map((e) => e.path.slice(e.path.lastIndexOf("/") + 1)));
    expect(expectsFail.filter((p) => indexedNames.has(p.slice(p.lastIndexOf("/") + 1)))).toEqual([]);
  });

  test("apps/examples/src holds no expected-failure or maintainer-probe file", () => {
    // The header-marker rules stay as a guard: a file that carries a marker is excluded and fails this test,
    // which says to move it to apps/examples/internal/.
    const misplaced = collectExamples(EXAMPLES_DIR).excluded.filter((x) => x.reason === "expected-failure" || x.reason === "internal-probe");
    expect(misplaced).toEqual([]);
  });

  test("collectExamples reports each excluded file with one reason", () => {
    const { examples, excluded } = collectExamples(EXAMPLES_DIR);
    expect(examples.map((e) => e.path)).toEqual(bundle.examples.map((e) => e.path));
    const reasonOf = new Map(excluded.map((x) => [x.path, x.reason]));
    expect(reasonOf.get("demos/island-sim/engine/tick.ts")).toBe("demo-module");
    expect(reasonOf.get("demos/island-sim/engine/tick.test.ts")).toBe("test-file");
    expect(reasonOf.get("tools/README.md")).toBe("readme");
    // Both now have a header comment that says what they show.
    expect(examples.map((e) => e.path)).toContain("demos/halopedia-agent.ts");
    expect(examples.map((e) => e.path)).toContain("demos/island-sim/index.ts");
    expect(excluded.filter((x) => x.reason === "no-summary")).toEqual([]);
    expect(reasonOf.size).toBe(excluded.length);
    expect(examples.filter((e) => reasonOf.has(e.path))).toEqual([]);
    // Most of apps/examples/src is not an entry file: the index stays the smaller part.
    expect(examples.length).toBeGreaterThan(40);
    expect(excluded.length).toBeGreaterThan(40);
  });

  test("exampleExclusion is one rule over path, header comment and summary", () => {
    const ok = "/**\n * Example 01: Simple Agent\n *\n * Builds one agent.\n */\nexport {};\n";
    expect(exampleExclusion("foundations/01-simple-agent.ts", ok, new Set())).toBeUndefined();
    expect(exampleExclusion("a/b.test.ts", ok, new Set())).toBe("test-file");
    expect(exampleExclusion("a/README.md", "# a\n\ntext", new Set())).toBe("readme");
    expect(exampleExclusion("demo/engine/x.ts", ok, new Set(["demo"]))).toBe("demo-module");
    expect(exampleExclusion("demo/index.ts", ok, new Set(["demo"]))).toBeUndefined();
    expect(exampleExclusion("a/x.ts", "/**\n * Aspirational Example (xfail target): thing\n *\n * GAP STATEMENT\n */\n", new Set())).toBe(
      "expected-failure",
    );
    expect(exampleExclusion("a/x.ts", "/**\n * Live probe — internal check.\n *\n * Runs against Ollama.\n */\n", new Set())).toBe("internal-probe");
    expect(exampleExclusion("a/x.ts", "import { a } from 'b'\n", new Set())).toBe("no-summary");
    // A marker in the body, not the header, does not exclude a working example.
    expect(exampleExclusion("a/x.ts", `${ok}// xfail note about something else\n`, new Set())).toBeUndefined();
  });
});

describe("results never carry an excluded-class file and never pad", () => {
  test("no search_docs or list_examples result for any table query is in an excluded class", async () => {
    const sourceOf = new Map(bundle.examples.map((e) => [e.path, e.source]));
    const bad: string[] = [];
    for (const { query } of [...QUERIES, ...NO_MATCH.map((n) => ({ query: n }))]) {
      const hits = (await searchDocs(query, 20)).filter((h) => h.kind === "examples").map((h) => ({ path: h.id, title: h.title }));
      for (const row of [...hits, ...(await listExamples(query))]) {
        for (const cls of EXCLUDED_CLASS) if (cls.test(row.path, row.title, sourceOf.get(row.path) ?? "")) bad.push(`${query} -> ${row.path} (${cls.name})`);
      }
      for (const h of await searchDocs(query, 20)) if (h.snippet.includes("GAP STATEMENT")) bad.push(`${query} -> ${h.id} (gap-statement snippet)`);
    }
    expect(bad).toEqual([]);
  });

  test("list_examples without a query lists only indexed examples, each one readable", async () => {
    const rows = await listExamples();
    expect(rows.length).toBe(bundle.examples.length);
    for (const cls of EXCLUDED_CLASS) expect(rows.filter((r) => cls.test(r.path, r.title, "")).map((r) => r.path)).toEqual([]);
    expect((await call("get_example", { path: rows[0]?.path ?? "" })).isError).toBeFalsy();
  });

  test("an excluded file is not served by get_example", async () => {
    const paths = [
      "interaction/hitl-approval-gate.ts",
      "internal/expected-failure/hitl-approval-gate.ts",
      "apps/examples/internal/probes/critique-probe.ts",
      "demos/island-sim/engine/tick.test.ts",
      "tools/README.md",
    ];
    for (const path of paths)
      expect((await call("get_example", { path })).isError).toBe(true);
  });

  test("a query with no good match returns zero examples and at most one docs hit, not a padded list", async () => {
    for (const query of NO_MATCH) {
      expect({ query, examples: (await listExamples(query)).length }).toEqual({ query, examples: 0 });
      // "kubernetes helm chart" keeps the one page that mentions Kubernetes health probes.
      expect({ query, padded: (await searchDocs(query)).length > 1 }).toEqual({ query, padded: false });
    }
    // An API name that does not exist does not hide the pages for the words that do.
    const partial = (await searchDocs("withFoo budget limit")).map((h) => h.id);
    expect(partial).toContain("features/cost-tracking");
  });

  test("list_examples with a query has a relevance floor: every row covers the query, with a summary", async () => {
    for (const { query } of QUERIES) {
      const rows = await listExamples(query);
      expect(rows.length).toBeLessThanOrEqual(5);
      for (const r of rows) expect({ query, path: r.path, hasSummary: (r.summary ?? "") !== "" }).toEqual({ query, path: r.path, hasSummary: true });
    }
    // One clear answer, then nothing: the 2026-12-02 hands-on check got island-sim internals here.
    const structured = (await listExamples("structured output")).map((r) => r.path);
    expect(structured[0]).toBe("foundations/09-structured-output.ts");
    expect(structured.length).toBeLessThanOrEqual(3);
    expect((await listExamples("diagnose a failed run")).map((r) => r.path)).toEqual(["advanced/diagnose-probe.ts"]);
  });
});

describe("server robustness", () => {
  const codeOf = (r: CallToolResult): string | undefined => (r.structuredContent as { error?: { code?: string } } | undefined)?.error?.code;
  const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

  test("empty, blank and non-string queries are invalid_params; list_examples treats a blank query as no query", async () => {
    for (const query of ["", "   ", 42, null]) expect(codeOf(await call("search_docs", { query }))).toBe("invalid_params");
    expect((await listExamples("   ")).length).toBe(bundle.examples.length);
    // Only stopwords or punctuation: nothing to search for, a normal empty result.
    const none = await call("search_docs", { query: "how do I ... ?" });
    expect(none.isError).toBeFalsy();
    expect((none.structuredContent as { results: unknown[] }).results).toEqual([]);
  });

  test("a very long query answers fast and does not come back in the response", async () => {
    const long = "how do I connect an MCP server to my agent with withMCP? ".repeat(4000);
    expect(long.length).toBeGreaterThan(200_000);
    const started = performance.now();
    const r = await call("search_docs", { query: long });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(r.isError).toBeFalsy();
    // Same answer as the sentence asked once: only the start of a long query is searched.
    const once = await searchDocs("how do I connect an MCP server to my agent with withMCP?", 5);
    expect((r.structuredContent as { results: Hit[] }).results.map((h) => h.id)).toEqual(once.map((h) => h.id));
    expect(once.map((h) => h.id)).toContain("guides/tools/mcp-tools");
    expect((await call("list_examples", { query: long })).isError).toBeFalsy();
    for (const tool of ["get_doc", "get_example"]) {
      const missing = await call(tool, { path: `nope/${"x".repeat(100_000)}` });
      expect(codeOf(missing)).toBe("not_found");
      expect(JSON.stringify(missing).length).toBeLessThan(2000);
    }
    const section = await call("get_doc", { path: "guides/quickstart", section: "y".repeat(100_000) });
    expect(codeOf(section)).toBe("not_found");
    expect(JSON.stringify(section).length).toBeLessThan(5000);
    expect(JSON.stringify(await call("get_skill", { name: "z".repeat(100_000) })).length).toBeLessThan(2000);
  });

  test("path traversal reads nothing outside the bundle", async () => {
    const paths = ["../../package.json", "../../../../etc/passwd", "/etc/passwd", "..\\..\\package.json", "tools/../../../package.json", "file:///etc/passwd"];
    for (const path of paths) {
      for (const tool of ["get_example", "get_doc"]) {
        const r = await call(tool, { path });
        expect({ tool, path, code: codeOf(r) }).toEqual({ tool, path, code: "not_found" });
        expect(textOf(r)).not.toContain("root:");
        expect(textOf(r)).not.toContain('"workspaces"');
      }
    }
    expect(codeOf(await call("get_skill", { name: "../../package.json" }))).toBe("not_found");
    await expect(client.readResource({ uri: "reactive-agents-docs://docs/../../package.json" })).rejects.toThrow(/Resource not found/);
  });

  test("get_doc takes a docs URL with a query string, an anchor, or both", async () => {
    const page = textOf(await call("get_doc", { path: "guides/tools/mcp-tools" }));
    const withQuery = await call("get_doc", { path: "https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=x&ref=y" });
    expect(textOf(withQuery)).toBe(page);
    for (const path of [
      "https://docs.reactiveagents.dev/guides/tools/mcp-tools/#transports",
      "https://docs.reactiveagents.dev/guides/tools/mcp-tools/?utm_source=x#transports",
      "/guides/tools/mcp-tools#transports",
      "guides/tools/mcp-tools.mdx#transports",
    ]) {
      const section = await call("get_doc", { path });
      expect({ path, isError: section.isError === true }).toEqual({ path, isError: false });
      expect(textOf(section)).toContain("## Transports");
      expect(textOf(section).length).toBeLessThan(page.length);
    }
  });

  test("an unknown skill is a not_found tool error that names the closest skills", async () => {
    const r = await call("get_skill", { name: "mcp-tools" });
    expect(codeOf(r)).toBe("not_found");
    expect((r.structuredContent as { error: { suggestions: string[] } }).error.suggestions).toContain("mcp-tool-integration");
    expect(textOf(r)).toContain("list_skills");
  });

  test("a long page comes back whole with a note that lists its sections; a section comes back without it", async () => {
    const largest = [...bundle.docs].sort((a, b) => b.body.length - a.body.length)[0];
    if (largest === undefined) throw new Error("no docs");
    // Guard: if a page outgrows this, get_doc needs a cap, not a note.
    expect(largest.body.length).toBeLessThan(60_000);
    const whole = textOf(await call("get_doc", { path: largest.path }));
    expect(whole).toContain(largest.body);
    expect(whole).toContain("Long page (");
    expect(whole).toContain("call get_doc with `section`");
    // A section the note lists: the shallowest depth with at least two headings (a lone h1 names the whole page).
    const depths = [...new Set(largest.headings.map((x) => x.depth))].sort((a, b) => a - b);
    const listed = depths.find((d) => largest.headings.filter((h) => h.depth === d).length >= 2);
    const first = largest.headings.find((h) => h.depth === listed);
    const part = textOf(await call("get_doc", { path: largest.path, section: first?.text ?? "" }));
    expect(part).not.toContain("Long page (");
    expect(part.length).toBeLessThan(whole.length);
    const small = [...bundle.docs].sort((a, b) => a.body.length - b.body.length)[0];
    expect(textOf(await call("get_doc", { path: small?.path ?? "" }))).not.toContain("Long page (");
  });

  test("a resource URI with a malformed percent-escape is resource-not-found, and the server keeps answering", async () => {
    await expect(client.readResource({ uri: "reactive-agents-docs://docs/%E0%A4%A" })).rejects.toThrow(/Resource not found/);
    await expect(client.readResource({ uri: "reactive-agents-docs://skills/%E0%A4%A" })).rejects.toThrow(/Resource not found/);
    expect((await call("version")).isError).toBeFalsy();
  });
});
