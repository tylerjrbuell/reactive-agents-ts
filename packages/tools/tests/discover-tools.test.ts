// Run: bun test packages/tools/tests/discover-tools.test.ts
//
// discover-tools must be HONEST. Root fix 2026-08-06: a query hunting a
// capability the permitted surface lacks ("read file" when only file-write is
// registered) used to return file-write as a confident match — the +1-per-token
// scorer hit "file" — and the model, told a read tool existed, thrashed and
// fabricated. The handler now applies a relevance floor and, on exhaustion,
// lists the COMPLETE set with an explicit "capability NOT available" signal.
import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import {
  DEFAULT_DISCLOSURE_CAP,
  discoverToolsTool,
  makeDiscoverToolsHandler,
  type DiscoverableTool,
  type DiscoverToolsState,
} from "../src/skills/discover-tools.js";
import {
  singularizeToken,
  splitQuerySubtokens,
} from "../src/skills/discover-tools-ranking.js";

const CATALOG: DiscoverableTool[] = [
  {
    name: "file-write",
    description:
      "Write text to a file, creating parent directories as needed (overwrites existing content).",
    parameters: [{ name: "path", type: "string", required: true }],
  },
  {
    name: "web-search",
    description: "Search the web and return the top results for a query.",
    parameters: [{ name: "query", type: "string", required: true }],
  },
];

async function run(query: string | undefined, catalog = CATALOG): Promise<string> {
  const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
  const state: DiscoverToolsState = {
    getAllToolDefinitions: () => catalog,
    discoveredRef,
  };
  const handler = makeDiscoverToolsHandler(state);
  const args = query === undefined ? {} : { query };
  return String(await Effect.runPromise(handler(args)));
}

describe("discover-tools handler — honesty", () => {
  it("does NOT report file-write as a match for a READ query (incidental token)", async () => {
    const out = await run("read file");
    // The old bug: "Top 1 tools matching 'read file' (now callable): file-write".
    expect(out).not.toContain("matching");
    expect(out).toContain("COMPLETE set");
    expect(out).toContain("NOT");
  });

  it("still lists the full set on an exhaustion answer so the model has ground truth", async () => {
    const out = await run("read file");
    // No pointer to a "## Skills" section that may not exist (audit 2026-11-06 row 9).
    expect(out).not.toContain("## Skills");
    expect(out).toContain("file-write");
    expect(out).toContain("web-search");
  });

  it("DOES return a confident match when the query clearly relates", async () => {
    const out = await run("search the web");
    expect(out).toContain("matching");
    expect(out).toContain("Skills are not listed here");
    expect(out).toContain("web-search");
    expect(out).not.toContain("file-write");
  });

  it("lists everything when no query is given", async () => {
    const out = await run(undefined);
    expect(out).toContain("2 TOOLS available");
    expect(out).toContain("Skills are not listed here");
    expect(out).toContain("file-write");
    expect(out).toContain("web-search");
  });

});

// An empty PERMITTED catalog is not an empty registry. Surface-hiding spike
// 2026-11-06 (acf2e652d): with builtins opt-in, 12 builtins were registered
// but filtered out of the run's catalog, and discover-tools answered "No tools
// registered." — a false claim. The catalog it sees is the run's permitted
// surface only; the text must say what it can and cannot see.
// Task-relevant appendix. A query answer ranks only the model's query, but the
// kernel already knows which tools the TASK needs. Live run (strict discover):
// query "crypto prices" returned crypto-price only; the task also needed
// web-search and the model never queried again. The kernel supplies its
// task-relevance ranking; discover-tools appends the unmatched ones and marks
// them discovered so they are callable next response. Synthetic fixtures only.
describe("discover-tools handler — task-relevant appendix", () => {
  const TASK_CATALOG: DiscoverableTool[] = [
    {
      name: "crypto-price",
      description: "Get current crypto prices for a coin symbol.",
      parameters: [{ name: "symbol", type: "string", required: true }],
    },
    {
      name: "web-search",
      description: "Search the web and return the top results.",
      parameters: [{ name: "query", type: "string", required: true }],
    },
    {
      name: "file-write",
      description: "Write text to a file.",
      parameters: [{ name: "path", type: "string", required: true }],
    },
    { name: "http-get", description: "Fetch a URL over HTTP.", parameters: [] },
    { name: "calc", description: "Evaluate an arithmetic expression.", parameters: [] },
    { name: "json-parse", description: "Parse a JSON string.", parameters: [] },
  ];

  async function runTask(
    query: string | undefined,
    taskRelevant: readonly string[] | undefined,
  ): Promise<{ out: string; discovered: Set<string> }> {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => TASK_CATALOG,
      discoveredRef,
      ...(taskRelevant === undefined ? {} : { getTaskRelevantTools: () => taskRelevant }),
    });
    const args = query === undefined ? {} : { query };
    const out = String(await Effect.runPromise(handler(args)));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    return { out, discovered };
  }

  const HEADER = "Also needed for this task (now callable):";

  it("appends unmatched task-relevant tools and marks them discovered", async () => {
    const { out, discovered } = await runTask("crypto prices", ["crypto-price", "web-search"]);
    const lines = out.split("\n");
    const at = lines.indexOf(HEADER);
    expect(at).toBeGreaterThan(-1);
    expect(lines[at - 1]).toStartWith("- crypto-price(");
    expect(lines[at + 1]).toStartWith("- web-search(");
    expect(lines.length).toBe(at + 2);
    expect([...discovered].sort()).toEqual(["crypto-price", "web-search"]);
  });

  it("drops names outside the permitted catalog", async () => {
    const { out, discovered } = await runTask("crypto prices", ["not-permitted", "web-search"]);
    expect(out).not.toContain("not-permitted");
    expect(out).toContain("- web-search(");
    expect(discovered.has("not-permitted")).toBe(false);
  });

  it("does not repeat a tool the query already matched", async () => {
    const { out } = await runTask("crypto prices", ["crypto-price"]);
    expect(out).not.toContain(HEADER);
    expect(out.split("- crypto-price(").length - 1).toBe(1);
  });

  it("caps the appendix at 4, keeping kernel order", async () => {
    const { out, discovered } = await runTask("crypto prices", [
      "json-parse",
      "web-search",
      "calc",
      "http-get",
      "file-write",
    ]);
    const lines = out.split("\n");
    const appended = lines.slice(lines.indexOf(HEADER) + 1).map((l) => l.split("(")[0]);
    expect(appended).toEqual(["- json-parse", "- web-search", "- calc", "- http-get"]);
    expect(discovered.has("file-write")).toBe(false);
  });

  it("absent accessor: output is byte-identical to the query-only answer", async () => {
    const { out, discovered } = await runTask("crypto prices", undefined);
    expect(out).toBe(
      [
        'Top 1 TOOLS matching "crypto prices" (callable functions — invoke by name with arguments):',
        "(Tools only. Skills are not listed here.)",
        "- crypto-price(symbol: string) — Get current crypto prices for a coin symbol.",
      ].join("\n"),
    );
    expect([...discovered]).toEqual(["crypto-price"]);
  });

  it("exhaustion and no-query paths are unchanged (no appendix)", async () => {
    const ranking = ["web-search", "calc"];
    const exhausted = await runTask("zzz unknown capability", ranking);
    const exhaustedBase = await runTask("zzz unknown capability", undefined);
    expect(exhausted.out).toBe(exhaustedBase.out);
    expect(exhausted.out).not.toContain(HEADER);
    const all = await runTask(undefined, ranking);
    const allBase = await runTask(undefined, undefined);
    expect(all.out).toBe(allBase.out);
    expect(all.out).not.toContain(HEADER);
  });
});

// Disclosure budget. Cortex run 01M8SV7GWQ4QESSHQEZNEFJ3TN (gemini, 3 visible
// tools): `discover-tools {}` then `{query:'recall'}` marked the whole catalog
// discovered, visible tools went 3 → 83 → 84, 5 iterations cost ~254k tokens.
// Discovered tools are pinned full outside the tool schema budget, so one call
// must never mark the catalog. Synthetic 50-tool catalog.
describe("discover-tools handler — disclosure budget", () => {
  const BIG: DiscoverableTool[] = Array.from({ length: 50 }, (_, i) => ({
    name: `svc-op-${i}`,
    description: `Operation number ${i} on the service. Long details follow here.`,
    parameters: [
      { name: "target_id", type: "string", required: true },
      { name: "options", type: "object", required: false },
    ],
  }));

  async function runBig(
    args: Record<string, unknown>,
    extra: Partial<DiscoverToolsState> = {},
  ): Promise<{ out: string; discovered: Set<string> }> {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({ getAllToolDefinitions: () => BIG, discoveredRef, ...extra });
    const out = String(await Effect.runPromise(handler(args)));
    return { out, discovered: await Effect.runPromise(Ref.get(discoveredRef)) };
  }

  it("{}: lists all 50 by name, marks zero discovered, no schema text", async () => {
    const { out, discovered } = await runBig({});
    expect(discovered.size).toBe(0);
    expect(out).toContain("50 TOOLS available");
    expect(out).toContain("- svc-op-0: Operation number 0 on the service.");
    expect(out).toContain("- svc-op-49:");
    expect(out).not.toContain("target_id");
    expect(out).not.toContain('"type"');
    expect(out).not.toContain("properties");
    expect(out).toContain('names: ["tool-a", "tool-b"]');
    expect(out).toContain("exact name as the query");
  });

  it("{query:'zzz'}: honest COMPLETE set by name, marks zero discovered, no schema text", async () => {
    const { out, discovered } = await runBig({ query: "zzz" });
    expect(discovered.size).toBe(0);
    expect(out).toContain("COMPLETE set");
    expect(out).toContain("NOT available");
    expect(out).toContain("- svc-op-49:");
    expect(out).not.toContain("target_id");
  });

  it("{}: empty query never discloses task-relevant schemas (FM1 P0)", async () => {
    const relevant = BIG.slice(10, 30).map((t) => t.name);
    const { out, discovered } = await runBig({}, { getTaskRelevantTools: () => relevant });
    expect(discovered.size).toBe(0);
    expect(out).not.toContain("target_id");
    expect(out).toContain("names:");
  });

  it("maxDisclosed and schemaBudget bound one keyword-match call (at least one tool)", async () => {
    const relevant = BIG.map((t) => t.name);
    const capped = await runBig({ query: "svc-op" }, { getTaskRelevantTools: () => relevant, maxDisclosed: 2 });
    expect(capped.discovered.size).toBe(2);
    const tiny = await runBig({ query: "svc-op" }, { getTaskRelevantTools: () => relevant, schemaBudget: 1 });
    expect(tiny.discovered.size).toBe(1);
  });

  it("an exact tool name as the query loads that tool (on-demand disclosure)", async () => {
    // svc-op-40..49 also contain "svc-op-4": only the exact names load.
    const { out, discovered } = await runBig({ query: "svc-op-4 svc-op-7" });
    expect(out).toContain('TOOLS matching "svc-op-4 svc-op-7"');
    expect([...discovered].sort()).toEqual(["svc-op-4", "svc-op-7"]);
  });

  it("a sanitized wire name (/ became _) loads the canonical tool", async () => {
    const mcp: DiscoverableTool = { name: "srv/do-thing", description: "Does the thing remotely.", parameters: [] };
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({ getAllToolDefinitions: () => [...BIG, mcp], discoveredRef });
    const out = String(await Effect.runPromise(handler({ query: "srv_do-thing" })));
    expect(out).toStartWith('Top 1 TOOLS matching "srv_do-thing"');
    expect([...(await Effect.runPromise(Ref.get(discoveredRef)))]).toEqual(["srv/do-thing"]);
  });

  it("a comma-separated query without spaces loads every named tool", async () => {
    const tools: DiscoverableTool[] = [
      { name: "x/a", description: "Alpha.", parameters: [] },
      { name: "x/b", description: "Beta.", parameters: [] },
    ];
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({ getAllToolDefinitions: () => [...BIG, ...tools], discoveredRef });
    await Effect.runPromise(handler({ query: "x/a,x/b" }));
    expect([...(await Effect.runPromise(Ref.get(discoveredRef)))].sort()).toEqual(["x/a", "x/b"]);
  });

  it("an exactly named tool larger than schemaBudget still loads in full", async () => {
    const huge: DiscoverableTool = {
      name: "srv/huge",
      description: "Huge schema. " + "x".repeat(2000),
      parameters: [{ name: "p", type: "string", required: true }],
    };
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => [...BIG, huge],
      discoveredRef,
      schemaBudget: 10,
      getTaskRelevantTools: () => [BIG[0]!.name, BIG[1]!.name],
    });
    const out = String(await Effect.runPromise(handler({ query: "srv_huge svc-op-3" })));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    expect(discovered.has("srv/huge")).toBe(true);
    expect(discovered.has("svc-op-3")).toBe(true);
    expect(out).toContain("- srv/huge(p: string)");
    // budget still bounds ranked extras
    expect(discovered.has(BIG[0]!.name)).toBe(false);
  });

  // The kernel catalog carries the offered meta tools, so one outside the
  // catalog is not offered this run: the answer must say it cannot be called.
  it("a query naming a meta tool the run does not offer: 'cannot be called', no catalog dump", async () => {
    const { out, discovered } = await runBig({ query: "recall" });
    expect(out).toStartWith('Harness tools matching "recall" that are not offered in this run (they cannot be called):');
    expect(out).toContain("- recall(");
    expect(out).not.toContain("call it directly");
    expect(out).not.toContain("svc-op-");
    expect(discovered.size).toBe(0);
  });

  it("a confident catalog match never lists un-offered meta tools beside it", async () => {
    // Kernel pin: an offered `recall` matched, and an un-offered `brief`
    // (its description mentions recall) was listed beside it.
    const offeredRecall: DiscoverableTool = { name: "recall", description: "Your working memory for this run.", parameters: [] };
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({ getAllToolDefinitions: () => [...BIG, offeredRecall], discoveredRef });
    const out = String(await Effect.runPromise(handler({ query: "recall" })));
    expect(out).toStartWith('Top 1 TOOLS matching "recall"');
    expect(out).not.toContain("Harness tools");
    expect(out).not.toContain("- brief(");
    expect(out).not.toContain("not offered");
  });
});

describe("discover-tools handler — empty permitted catalog", () => {
  async function runEmpty(unlisted?: number): Promise<string> {
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => [],
      discoveredRef: await Effect.runPromise(Ref.make(new Set<string>())),
      ...(unlisted === undefined ? {} : { getUnlistedToolCount: () => unlisted }),
    });
    return String(await Effect.runPromise(handler({ query: "read file" })));
  }

  it("never claims nothing is registered when it cannot see the registry", async () => {
    const out = await runEmpty();
    expect(out).not.toContain("No tools registered");
    expect(out).toContain("No tools are available to you in this run");
    // States the limit of its view: tools not enabled for the run are not listed.
    expect(out).toContain("not enabled for this run are not listed");
  });

  it("registered-but-not-permitted: names the count of unlisted tools", async () => {
    const out = await runEmpty(12);
    expect(out).not.toContain("No tools registered");
    expect(out).toContain("No tools are available to you in this run");
    expect(out).toContain("12 registered tools are not enabled for this run");
  });

  it("truly empty registry (unlisted count known to be 0): says so", async () => {
    const out = await runEmpty(0);
    expect(out).toBe("No tools are registered.");
  });
});

// 5,101-trace audit regressions (FM1 P0, FM2 P1, FM4 P1).
describe("discover-tools handler — 5,101-trace audit (FM1/FM2/FM4)", () => {
  const MCP_CATALOG: DiscoverableTool[] = [
    ...Array.from({ length: 30 }, (_, i) => ({
      name: `misc/tool-${i}`,
      description: `Miscellaneous helper ${i} for unrelated tasks.`,
      parameters: [
        { name: "payload", type: "object", required: true },
        { name: "mode", type: "string", required: false },
      ],
    })),
    {
      name: "notion/notion-update-page",
      description: "Update an existing Notion page.",
      parameters: [{ name: "page_id", type: "string", required: true }],
    },
    {
      name: "notion/notion-update-data-source",
      description: "Update a Notion data source schema.",
      parameters: [{ name: "data_source_id", type: "string", required: true }],
    },
    {
      name: "notion/notion-create-page",
      description: "Create a single Notion page.",
      parameters: [{ name: "title", type: "string", required: true }],
    },
    {
      name: "notion/notion-create-pages",
      description: "Create multiple Notion pages.",
      parameters: [{ name: "pages", type: "array", required: true }],
    },
    {
      name: "notion/notion-delete-databases",
      description: "Delete Notion databases.",
      parameters: [{ name: "database_ids", type: "array", required: true }],
    },
  ];

  async function runMcp(
    args: Record<string, unknown>,
    extra: Partial<DiscoverToolsState> = {},
  ): Promise<{ out: string; discovered: Set<string> }> {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => MCP_CATALOG,
      discoveredRef,
      ...extra,
    });
    const out = String(await Effect.runPromise(handler(args)));
    return { out, discovered: await Effect.runPromise(Ref.get(discoveredRef)) };
  }

  it("FM1: empty query on 35-tool catalog promotes zero schemas and instructs names: [...]", async () => {
    const { out, discovered } = await runMcp(
      { query: "" },
      { getTaskRelevantTools: () => MCP_CATALOG.slice(0, 10).map((t) => t.name) },
    );
    expect(discovered.size).toBe(0);
    expect(out).toContain("35 TOOLS available");
    expect(out).toContain("notion/notion-create-pages");
    expect(out).not.toContain("payload");
    expect(out).not.toContain("page_id");
    expect(out).toContain("names:");
  });

  it("FM1: weak-hit query ('Umami analytics') promotes zero schemas, keeps honest COMPLETE set", async () => {
    const { out, discovered } = await runMcp(
      { query: "Umami analytics" },
      { getTaskRelevantTools: () => MCP_CATALOG.slice(0, 10).map((t) => t.name) },
    );
    expect(discovered.size).toBe(0);
    expect(out).toContain("COMPLETE set");
    expect(out).toContain("NOT available");
    expect(out).toContain("misc/tool-0");
    expect(out).toContain("notion/notion-update-page");
    expect(out).not.toContain("payload");
    expect(out).not.toContain("page_id");
    expect(out).toContain("names:");
  });

  it("FM2: discoverToolsTool schema exposes optional names string[] parameter", () => {
    const namesParam = discoverToolsTool.parameters.find((p) => p.name === "names");
    expect(namesParam).toBeDefined();
    expect(namesParam?.type).toBe("array");
    expect(namesParam?.required).toBe(false);
    expect(namesParam?.items?.type).toBe("string");
  });

  it("FM2: explicit names array promotes all requested matching tools", async () => {
    const { out, discovered } = await runMcp({
      names: [
        "notion/notion-update-page",
        "notion/notion-update-data-source",
        "notion/notion-create-page",
      ],
    });
    expect([...discovered].sort()).toEqual([
      "notion/notion-create-page",
      "notion/notion-update-data-source",
      "notion/notion-update-page",
    ]);
    expect(out).toContain("- notion/notion-update-page(page_id: string)");
    expect(out).toContain("- notion/notion-update-data-source(data_source_id: string)");
    expect(out).toContain("- notion/notion-create-page(title: string)");
  });

  it("FM2: multi-name space-separated query splits and promotes all requested tools", async () => {
    const { out, discovered } = await runMcp({
      query: "notion-update-page notion-update-data-source notion-create-page",
    });
    expect([...discovered].sort()).toEqual([
      "notion/notion-create-page",
      "notion/notion-update-data-source",
      "notion/notion-update-page",
    ]);
    expect(out).toContain("- notion/notion-update-page(page_id: string)");
    expect(out).toContain("- notion/notion-update-data-source(data_source_id: string)");
    expect(out).toContain("- notion/notion-create-page(title: string)");
  });

  it("FM2: explicit names with unknown entries reports unmatched honestly without dumping catalog", async () => {
    const { out, discovered } = await runMcp({
      names: ["notion/notion-create-page", "notion/no-such-tool"],
    });
    expect([...discovered]).toEqual(["notion/notion-create-page"]);
    expect(out).toContain("notion/no-such-tool");
    expect(out).not.toContain("misc/tool-0");
  });

  it("FM4: underscore variant notion_create_pages resolves to notion/notion-create-pages", async () => {
    const { out, discovered } = await runMcp({ query: "notion_create_pages" });
    expect([...discovered]).toEqual(["notion/notion-create-pages"]);
    expect(out).toContain("- notion/notion-create-pages(pages: array)");
  });

  it("FM4: duplicate prefix notion-notion-delete-databases resolves to notion/notion-delete-databases", async () => {
    const { out, discovered } = await runMcp({ query: "notion-notion-delete-databases" });
    expect([...discovered]).toEqual(["notion/notion-delete-databases"]);
    expect(out).toContain("- notion/notion-delete-databases(database_ids: array)");
  });

  it("FM4: names array accepts normalized variants", async () => {
    const { discovered } = await runMcp({
      names: ["notion_create_pages", "notion-notion-delete-databases"],
    });
    expect([...discovered].sort()).toEqual([
      "notion/notion-create-pages",
      "notion/notion-delete-databases",
    ]);
  });
});

// Item 141 audit regressions: disclosure caps, grouped empty/weak index,
// rankByQuery name/namespace priority, cumulative schemaBudget enforcement.
describe("discover-tools handler — Item 141 regressions", () => {
  const CATALOG_142: DiscoverableTool[] = [
    ...Array.from({ length: 77 }, (_, i) => ({
      name: `notion/notion-op-${i}`,
      description: `Perform Notion workspace operation ${i} on pages or databases.`,
      parameters: [
        { name: "page_id", type: "string", required: true },
        { name: "content", type: "string", required: false },
      ],
    })),
    ...Array.from({ length: 25 }, (_, i) => ({
      name: `playwright/browser_action_${i}`,
      description: `Execute Playwright browser action ${i} on the active tab.`,
      parameters: [{ name: "selector", type: "string", required: false }],
    })),
    ...Array.from({ length: 22 }, (_, i) => ({
      name: `umami/metric_${i}`,
      description: `Fetch Umami analytics metric ${i} for a website.`,
      parameters: [{ name: "websiteId", type: "string", required: true }],
    })),
    {
      name: "umami/list_websites",
      description: "List websites tracked in Umami analytics.",
      parameters: [],
    },
    {
      name: "todo",
      description: "List websites and manage a todo list for website tasks.",
      parameters: [{ name: "action", type: "string", required: true }],
    },
    ...Array.from({ length: 16 }, (_, i) => ({
      name: `builtin-tool-${i}`,
      description: `Built-in helper utility ${i} for general operations.`,
      parameters: [{ name: "input", type: "string", required: true }],
    })),
  ];

  it("tightens DEFAULT_DISCLOSURE_CAP to 5 or fewer and honors maxDisclosed", async () => {
    expect(DEFAULT_DISCLOSURE_CAP).toBeLessThanOrEqual(5);
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef,
    });
    await Effect.runPromise(handler({ query: "notion" }));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    expect(discovered.size).toBeLessThanOrEqual(DEFAULT_DISCLOSURE_CAP);
    expect(discovered.size).toBeGreaterThan(0);

    const customRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const customHandler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef: customRef,
      maxDisclosed: 7,
    });
    await Effect.runPromise(customHandler({ query: "notion" }));
    const customDiscovered = await Effect.runPromise(Ref.get(customRef));
    expect(customDiscovered.size).toBe(7);
  });

  it("suppresses task-relevant appendix on exact-name and names[] lookups", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef,
      getTaskRelevantTools: () => [
        "playwright/browser_action_0",
        "builtin-tool-0",
        "builtin-tool-1",
      ],
    });
    const exactOut = String(await Effect.runPromise(handler({ query: "umami/list_websites" })));
    const exactDiscovered = await Effect.runPromise(Ref.get(discoveredRef));
    expect(exactOut).not.toContain("Also needed for this task");
    expect([...exactDiscovered]).toEqual(["umami/list_websites"]);

    const namesRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const namesHandler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef: namesRef,
      getTaskRelevantTools: () => [
        "playwright/browser_action_0",
        "builtin-tool-0",
      ],
    });
    const namesOut = String(await Effect.runPromise(namesHandler({ names: ["umami/list_websites"] })));
    const namesDiscovered = await Effect.runPromise(Ref.get(namesRef));
    expect(namesOut).not.toContain("Also needed for this task");
    expect([...namesDiscovered]).toEqual(["umami/list_websites"]);
  });

  it("groups 142-tool empty-query and weak-hit catalogs compactly (< 4,000 chars)", async () => {
    expect(CATALOG_142.length).toBe(142);
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef,
    });
    const emptyOut = String(await Effect.runPromise(handler({})));
    expect(emptyOut.length).toBeLessThan(4000);
    expect(emptyOut).toContain("142");
    expect(emptyOut).toContain("notion (77");
    expect(emptyOut).toContain("playwright (25");
    expect(emptyOut).toContain("umami (23");
    expect(emptyOut).not.toContain("page_id");
    expect((await Effect.runPromise(Ref.get(discoveredRef))).size).toBe(0);

    const weakOut = String(await Effect.runPromise(handler({ query: "zzz-no-such-capability" })));
    expect(weakOut.length).toBeLessThan(4000);
    expect(weakOut).toContain("notion (77");
    expect(weakOut).toContain("NOT available");
    expect((await Effect.runPromise(Ref.get(discoveredRef))).size).toBe(0);
  });

  it("rankByQuery ranks umami/list_websites ahead of shorter-named todo", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CATALOG_142,
      discoveredRef,
    });
    const out1 = String(await Effect.runPromise(handler({ query: "umami list websites" })));
    const firstMatch1 = out1.split("\n").find((l) => l.startsWith("- "));
    expect(firstMatch1).toContain("umami/list_websites");

    const out2 = String(await Effect.runPromise(handler({ query: "list websites" })));
    const firstMatch2 = out2.split("\n").find((l) => l.startsWith("- "));
    expect(firstMatch2).toContain("umami/list_websites");

    const out3 = String(await Effect.runPromise(handler({ query: "umami websites" })));
    const firstMatch3 = out3.split("\n").find((l) => l.startsWith("- "));
    expect(firstMatch3).toContain("umami/list_websites");
  });

  it("enforces cumulative schemaBudget across multiple discover-tools calls", async () => {
    const heavyCatalog: DiscoverableTool[] = Array.from({ length: 10 }, (_, i) => ({
      name: `heavy/tool-${i}`,
      description: `Heavy tool ${i}. ` + "x".repeat(320),
      parameters: [{ name: "payload", type: "object", required: true }],
    }));
    const perToolCost = Math.ceil(JSON.stringify(heavyCatalog[0]).length / 4);
    const budget = perToolCost * 2 + 10;

    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => heavyCatalog,
      discoveredRef,
      schemaBudget: budget,
    });

    await Effect.runPromise(handler({ names: ["heavy/tool-0", "heavy/tool-1"] }));
    const afterFirst = await Effect.runPromise(Ref.get(discoveredRef));
    expect([...afterFirst].sort()).toEqual(["heavy/tool-0", "heavy/tool-1"]);

    const secondOut = String(
      await Effect.runPromise(handler({ names: ["heavy/tool-2", "heavy/tool-3"] })),
    );
    const afterSecond = await Effect.runPromise(Ref.get(discoveredRef));
    expect([...afterSecond].sort()).toEqual(["heavy/tool-0", "heavy/tool-1"]);
    expect(secondOut).toContain("budget");
    expect(secondOut).toContain("remaining");
    expect(secondOut).toContain("heavy/tool-2");
  });

  it("matches spawn-agent for synonym query \"spawn worker\" above RELEVANCE_FLOOR", async () => {
    const catalog: DiscoverableTool[] = [
      {
        name: "spawn-agent",
        description: "Launch a child agent to execute a subtask.",
        parameters: [{ name: "task", type: "string", required: true }],
      },
      {
        name: "file-read",
        description: "Read a file from disk.",
        parameters: [{ name: "path", type: "string", required: true }],
      },
    ];
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => catalog,
      discoveredRef,
    });
    const out = String(await Effect.runPromise(handler({ query: "spawn worker" })));
    expect(out).toContain("spawn-agent");
    expect(out).not.toContain("didn't closely keyword-match");
    expect((await Effect.runPromise(Ref.get(discoveredRef))).has("spawn-agent")).toBe(true);
  });
});

// Item 161 regressions (2026-12-20 live Cortex traces):
// 1. Rediscovery loop redirect (01MAB0GC1B8CGC8CH2N0NB7ZAK)
// 2. Noisy file/code appendix suppression on non-code queries
// 3. Additive optional availableLazyServers hint seam (01MAB0PXRGKGWQ1ZH94QCK3AAA, 01MAB0SCCV9WX5GC4EET8M1BNT)
describe("discover-tools handler — Item 161 regressions", () => {
  const CRYPTO_CATALOG: DiscoverableTool[] = [
    {
      name: "crypto-price",
      description: "Get current crypto prices for a coin symbol like BTC, ETH, or XRP.",
      parameters: [{ name: "symbol", type: "string", required: true }],
    },
    {
      name: "web-search",
      description: "Search the web and return the top results for a query.",
      parameters: [{ name: "query", type: "string", required: true }],
    },
    {
      name: "grep",
      description: "Search file contents for a regex pattern to find where something is defined.",
      parameters: [{ name: "pattern", type: "string", required: true }],
    },
    {
      name: "file-read",
      description: "Read the contents of a file from disk.",
      parameters: [{ name: "path", type: "string", required: true }],
    },
    {
      name: "code-execute",
      description: "Execute code in a sandboxed environment.",
      parameters: [{ name: "code", type: "string", required: true }],
    },
  ];

  async function runWithRef(
    args: Record<string, unknown>,
    discoveredRef: Ref.Ref<Set<string>>,
    extra: Partial<DiscoverToolsState> = {},
  ): Promise<{ out: string; discovered: Set<string> }> {
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => CRYPTO_CATALOG,
      discoveredRef,
      ...extra,
    });
    const out = String(await Effect.runPromise(handler(args)));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    return { out, discovered };
  }

  it("emits imperative redirect when all requested names[] are already discovered", async () => {
    const discoveredRef = await Effect.runPromise(
      Ref.make(new Set(["crypto-price", "web-search"])),
    );
    const { out, discovered } = await runWithRef(
      { names: ["crypto-price", "web-search"] },
      discoveredRef,
    );
    expect(out.split("\n")[0]).toBe(
      "ALREADY DISCOVERED & CALLABLE: crypto-price, web-search — call them directly now. Do NOT call discover-tools again for these names.",
    );
    expect([...discovered].sort()).toEqual(["crypto-price", "web-search"]);
  });

  it("handles partial mix in names[]: redirects already-discovered and promotes new tools", async () => {
    const discoveredRef = await Effect.runPromise(
      Ref.make(new Set(["crypto-price"])),
    );
    const { out, discovered } = await runWithRef(
      { names: ["crypto-price", "web-search"] },
      discoveredRef,
    );
    expect(out.split("\n")[0]).toContain("ALREADY DISCOVERED & CALLABLE: crypto-price");
    expect(out.split("\n")[0]).toContain("do NOT call discover-tools again");
    expect(out).toContain("- web-search(query: string)");
    expect(out).toContain("[already discovered]");
    expect([...discovered].sort()).toEqual(["crypto-price", "web-search"]);
  });

  it("emits imperative redirect for multi-name query rediscovery", async () => {
    const discoveredRef = await Effect.runPromise(
      Ref.make(new Set(["crypto-price", "web-search"])),
    );
    const { out } = await runWithRef(
      { query: "crypto-price web-search" },
      discoveredRef,
    );
    expect(out.split("\n")[0]).toBe(
      "ALREADY DISCOVERED & CALLABLE: crypto-price, web-search — call them directly now. Do NOT call discover-tools again for these names.",
    );
  });

  it("emits imperative redirect on keyword query whose top matches are already discovered and skips appendix", async () => {
    const discoveredRef = await Effect.runPromise(
      Ref.make(new Set(["crypto-price"])),
    );
    const { out, discovered } = await runWithRef(
      { query: "crypto price" },
      discoveredRef,
      { getTaskRelevantTools: () => ["crypto-price", "web-search", "grep"] },
    );
    expect(out.split("\n")[0]).toBe(
      "ALREADY DISCOVERED & CALLABLE: crypto-price — call them directly now. Do NOT call discover-tools again for these names.",
    );
    expect(out).not.toContain("Also needed for this task");
    expect([...discovered]).toEqual(["crypto-price"]);
  });

  it("suppresses unrelated file/code tools from appendix when query matched non-code tools", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const { out, discovered } = await runWithRef(
      { query: "price of xrp" },
      discoveredRef,
      { getTaskRelevantTools: () => ["crypto-price", "grep", "file-read", "code-execute", "web-search"] },
    );
    expect(out).toContain("- crypto-price(");
    expect(out).toContain("- web-search(");
    expect(out).not.toContain("- grep(");
    expect(out).not.toContain("- file-read(");
    expect(out).not.toContain("- code-execute(");
    expect([...discovered].sort()).toEqual(["crypto-price", "web-search"]);
  });

  it("keeps file/code tools in appendix when the query itself matched a file/code tool", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const { out, discovered } = await runWithRef(
      { query: "read file contents" },
      discoveredRef,
      { getTaskRelevantTools: () => ["file-read", "grep"] },
    );
    expect(out).toContain("- file-read(");
    expect(out).toContain("- grep(");
    expect([...discovered].sort()).toEqual(["file-read", "grep"]);
  });

  it("appends lazy MCP server hint on miss for unloaded airbnb and notion servers", async () => {
    const lazyServers = [
      { name: "airbnb", toolCount: 12 },
      { name: "notion", toolCount: 77 },
    ];
    const ref1 = await Effect.runPromise(Ref.make(new Set<string>()));
    const airbnb = await runWithRef(
      { query: "airbnb" },
      ref1,
      { availableLazyServers: () => lazyServers },
    );
    expect(airbnb.out).toContain(
      "Lazy MCP server 'airbnb' (12 tools) is available but NOT loaded yet. Call load_mcp_server({ name: 'airbnb' }) to load it so its tools become available.",
    );
    expect(airbnb.out).not.toContain("Lazy MCP server 'notion'");

    const ref2 = await Effect.runPromise(Ref.make(new Set<string>()));
    const notion = await runWithRef(
      { query: "notion search pages" },
      ref2,
      { availableLazyServers: () => lazyServers },
    );
    expect(notion.out).toContain(
      "Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet. Call load_mcp_server({ name: 'notion' }) to load it so its tools become available.",
    );
  });

  it("appends lazy MCP server hint on unmatched server-prefix names[] and supports custom loadToolName", async () => {
    const ref1 = await Effect.runPromise(Ref.make(new Set<string>()));
    const prefixed = await runWithRef(
      { names: ["notion/search-pages"] },
      ref1,
      { availableLazyServers: () => [{ name: "notion", toolCount: 77 }] },
    );
    expect(prefixed.out).toContain(
      "Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet. Call load_mcp_server({ name: 'notion' }) to load it so its tools become available.",
    );

    const ref2 = await Effect.runPromise(Ref.make(new Set<string>()));
    const custom = await runWithRef(
      { query: "slack messages" },
      ref2,
      { availableLazyServers: () => [{ name: "slack", loadToolName: "load_server" }] },
    );
    expect(custom.out).toContain(
      "Lazy MCP server 'slack' is available but NOT loaded yet. Call load_server({ name: 'slack' }) to load it so its tools become available.",
    );

    const ref3 = await Effect.runPromise(Ref.make(new Set<string>()));
    const cortexStyle = await runWithRef(
      { query: "linear issues" },
      ref3,
      { availableLazyServers: () => [{ name: "linear", toolCount: 9, loadToolParam: "server" }] },
    );
    expect(cortexStyle.out).toContain(
      "Lazy MCP server 'linear' (9 tools) is available but NOT loaded yet. Call load_mcp_server({ server: 'linear' }) to load it so its tools become available.",
    );
  });

  it("appends lazy MCP server hint when catalog is empty or query hits an unrelated tool with server prefix", async () => {
    const emptyHandler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => [],
      discoveredRef: await Effect.runPromise(Ref.make(new Set<string>())),
      availableLazyServers: () => [{ name: "notion", toolCount: 77 }],
    });
    const emptyOut = String(await Effect.runPromise(emptyHandler({ query: "notion/search" })));
    expect(emptyOut).toContain(
      "Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet. Call load_mcp_server({ name: 'notion' }) to load it so its tools become available.",
    );

    const ref = await Effect.runPromise(Ref.make(new Set<string>()));
    const mixed = await runWithRef(
      { query: "notion search web" },
      ref,
      { availableLazyServers: () => [{ name: "notion", toolCount: 77 }] },
    );
    expect(mixed.out).toContain(
      "Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet. Call load_mcp_server({ name: 'notion' }) to load it so its tools become available.",
    );
  });

  it("omits lazy MCP server hints when availableLazyServers is not provided", async () => {
    const ref = await Effect.runPromise(Ref.make(new Set<string>()));
    const { out } = await runWithRef({ query: "airbnb" }, ref);
    expect(out).not.toContain("Lazy MCP server");
  });

  it("omits lazy MCP server hints for servers already prefixed in the live catalog or with confident matches", async () => {
    const liveCatalog: DiscoverableTool[] = [
      ...CRYPTO_CATALOG,
      {
        name: "notion/notion-create-pages",
        description: "Create one or more pages in Notion.",
        parameters: [{ name: "pages", type: "array", required: true }],
      },
      {
        name: "umami/list_websites",
        description: "List Umami analytics websites.",
        parameters: [],
      },
    ];
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => liveCatalog,
      discoveredRef,
      availableLazyServers: () => [
        { name: "notion", toolCount: 77 },
        { name: "umami", toolCount: 23 },
        { name: "airbnb", toolCount: 12 },
      ],
    });

    const queryOut = String(await Effect.runPromise(handler({ query: "notion create pages" })));
    expect(queryOut).toContain("notion/notion-create-pages");
    expect(queryOut).not.toContain("Lazy MCP server 'notion'");

    const missingOut = String(await Effect.runPromise(handler({ names: ["notion/non-existent"] })));
    expect(missingOut).toContain("No tools matched");
    expect(missingOut).not.toContain("Lazy MCP server 'notion'");

    const mixedOut = String(await Effect.runPromise(handler({ query: "notion airbnb" })));
    expect(mixedOut).not.toContain("Lazy MCP server 'notion'");
    expect(mixedOut).toContain("Lazy MCP server 'airbnb'");
  });

  it("allows a single exact names[] request across servers even after cumulative schemaBudget is exhausted", async () => {
    const multiServerCatalog: DiscoverableTool[] = [
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `umami/metric-${i}`,
        description: `Umami metric ${i}. ` + "x".repeat(400),
        parameters: [{ name: "websiteId", type: "string", required: true }],
      })),
      {
        name: "notion/notion-create-pages",
        description: "Create Notion pages. " + "y".repeat(400),
        parameters: [{ name: "pages", type: "array", required: true }],
      },
    ];
    const perToolCost = Math.ceil(JSON.stringify(multiServerCatalog[0]).length / 4);
    const budget = perToolCost * 2 + 10;

    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => multiServerCatalog,
      discoveredRef,
      schemaBudget: budget,
    });

    await Effect.runPromise(handler({ names: ["umami/metric-0", "umami/metric-1"] }));
    const afterUmami = await Effect.runPromise(Ref.get(discoveredRef));
    expect([...afterUmami].sort()).toEqual(["umami/metric-0", "umami/metric-1"]);

    const singleOut = String(
      await Effect.runPromise(handler({ names: ["notion/notion-create-pages"] })),
    );
    const afterNotion = await Effect.runPromise(Ref.get(discoveredRef));
    expect(afterNotion.has("notion/notion-create-pages")).toBe(true);
    expect(singleOut).toContain("- notion/notion-create-pages(pages: array)");
    expect(singleOut).not.toContain("Schema budget reached");
  });

  it("omits loadHint and never instructs discover-tools retry in budgetNote when tools are deferred", async () => {
    const heavyCatalog: DiscoverableTool[] = Array.from({ length: 6 }, (_, i) => ({
      name: `heavy/tool-${i}`,
      description: `Heavy tool ${i}. ` + "x".repeat(320),
      parameters: [{ name: "payload", type: "object", required: true }],
    }));
    const perToolCost = Math.ceil(JSON.stringify(heavyCatalog[0]).length / 4);
    const budget = perToolCost * 2 + 10;

    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => heavyCatalog,
      discoveredRef,
      schemaBudget: budget,
    });

    await Effect.runPromise(handler({ names: ["heavy/tool-0", "heavy/tool-1"] }));
    const deferredOut = String(
      await Effect.runPromise(handler({ names: ["heavy/tool-2", "heavy/tool-3"] })),
    );
    expect(deferredOut).toContain("Schema budget reached");
    expect(deferredOut).toContain("heavy/tool-2");
    expect(deferredOut).toContain("final-answer");
    expect(deferredOut).not.toContain('listed by name only, not loaded.');
    expect(deferredOut).not.toContain('call discover-tools with names:');
    expect(deferredOut).not.toContain('single name in names: ["tool"]');
  });
});

describe("discover-tools — lazy MCP auto-disclosure & honest hydration status (Item 227)", () => {
  const baseCatalog: DiscoverableTool[] = [
    {
      name: "web-search",
      description: "Search the web.",
      parameters: [{ name: "query", type: "string", required: true }],
    },
    {
      name: "load_mcp_server",
      description: "Connect a registered MCP server on demand.",
      parameters: [{ name: "server", type: "string", required: true }],
    },
  ];

  it("auto-discloses load_mcp_server in the same call when emitting an unloaded lazy server hint", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => baseCatalog,
      discoveredRef,
      availableLazyServers: () => [
        { name: "notion", toolCount: 77, loadToolName: "load_mcp_server", loadToolParam: "server" },
      ],
    });

    const out = String(await Effect.runPromise(handler({ names: ["notion"] })));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    expect(out).toContain("Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet.");
    expect(out).toContain("load_mcp_server is now loaded and callable");
    expect(discovered.has("load_mcp_server")).toBe(true);
  });

  it("never emits COMPLETE set of TOOLS while a lazy MCP server is pending or failed", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const pendingHandler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => baseCatalog,
      discoveredRef,
      availableLazyServers: () => [
        { name: "notion", toolCount: 77, loadToolName: "load_mcp_server", loadToolParam: "server", status: "pending" },
      ],
    });
    const pendingOut = String(await Effect.runPromise(pendingHandler({ query: "create page" })));
    expect(pendingOut).not.toContain("COMPLETE set");
    expect(pendingOut).toContain("pending hydration");
    expect(pendingOut).toContain("notion");

    const failedHandler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => baseCatalog,
      discoveredRef,
      availableLazyServers: () => [
        {
          name: "notion",
          toolCount: 77,
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
          status: "failed",
          error: "401 unauthorized",
        },
      ],
    });
    const failedOut = String(await Effect.runPromise(failedHandler({ query: "create page" })));
    expect(failedOut).not.toContain("COMPLETE set");
    expect(failedOut).toContain("failed to connect mid-run");
    expect(failedOut).toContain("401 unauthorized");
  });

  it("reads dynamically hydrated tools from getDynamicToolDefinitions on subsequent calls", async () => {
    let live: DiscoverableTool[] = [...baseCatalog];
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => baseCatalog,
      getDynamicToolDefinitions: () => Effect.succeed(live),
      discoveredRef,
    });

    const before = String(await Effect.runPromise(handler({ query: "create page" })));
    expect(before).not.toContain("notion/notion-create-pages");

    live = [
      ...baseCatalog,
      {
        name: "notion/notion-create-pages",
        description: "Create one or more Notion pages.",
        parameters: [{ name: "pages", type: "array", required: true }],
      },
    ];
    const after = String(await Effect.runPromise(handler({ query: "create page" })));
    expect(after).toContain("notion/notion-create-pages");
    expect((await Effect.runPromise(Ref.get(discoveredRef))).has("notion/notion-create-pages")).toBe(true);
  });

  it("matches unloaded lazy MCP server by summary and sampleTools tokens (e.g. 'library docs' -> context7)", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => [
        ...baseCatalog,
        {
          name: "load_mcp_server",
          description: "Connect an MCP server.",
          parameters: [{ name: "server", type: "string", required: true }],
        },
      ],
      discoveredRef,
      availableLazyServers: () => [
        {
          name: "context7",
          toolCount: 2,
          summary: "Up-to-date library documentation and API references",
          sampleTools: ["resolve-library-id", "query-docs"],
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
        },
        {
          name: "airbnb",
          toolCount: 4,
          summary: "Search vacation rentals and listings",
          sampleTools: ["airbnb_search", "airbnb_listing_details"],
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
        },
      ],
    });

    const out = String(await Effect.runPromise(handler({ query: "library docs" })));
    expect(out).toContain("Lazy MCP server 'context7'");
    expect(out).toContain("resolve-library-id");
    expect(out).toContain("load_mcp_server({ server: 'context7' })");
    expect(out).not.toContain("Lazy MCP server 'airbnb'");
    expect((await Effect.runPromise(Ref.get(discoveredRef))).has("load_mcp_server")).toBe(true);
  });
});

// Dec 25-26 traces (01MASQ1S7MQCESZ27G66SH2YZB, 01MASP0FY4HMPP6X9MWSCG61M0):
// lexical splitting (hyphen/underscore/slash/camelCase), plural normalization,
// crypto/price synonyms, truthful alreadyVisible [already callable] status,
// compact miss fallback, and unlistedTools disabled built-in reporting.
describe("discover-tools — ranking, visibility honesty, and unlisted built-ins", () => {
  const RANKING_CATALOG: DiscoverableTool[] = [
    {
      name: "crypto-price",
      description: "Get current crypto prices for a coin symbol like BTC or ETH.",
      parameters: [{ name: "symbol", type: "string", required: true }],
    },
    {
      name: "crypto-toolkit",
      description: "Utility tool for crypto portfolio diagnostics.",
      parameters: [{ name: "wallet", type: "string", required: true }],
    },
    {
      name: "configure-tools",
      description: "Configure an agent with tools for a task.",
      parameters: [{ name: "names", type: "array", required: true }],
    },
    {
      name: "web-search",
      description: "Search the web and return the top results for a query.",
      parameters: [{ name: "query", type: "string", required: true }],
    },
  ];

  async function runRanking(
    args: Record<string, unknown>,
    extra: Partial<DiscoverToolsState> = {},
    catalog: readonly DiscoverableTool[] = RANKING_CATALOG,
  ): Promise<{ out: string; discovered: Set<string> }> {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => catalog,
      discoveredRef,
      ...extra,
    });
    const out = String(await Effect.runPromise(handler(args)));
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    return { out, discovered };
  }

  it("matches crypto-price for 'crypto price market data'", async () => {
    const { out, discovered } = await runRanking({ query: "crypto price market data" });
    expect(out).toContain("Top ");
    expect(out).toContain("- crypto-price(symbol: string)");
    expect(out).not.toContain("didn't closely keyword-match");
    expect(discovered.has("crypto-price")).toBe(true);
  });

  it("matches crypto-price for synonym query 'cryptocurrency market'", async () => {
    const { out, discovered } = await runRanking({ query: "cryptocurrency market" });
    expect(out).toContain("Top ");
    expect(out).toContain("- crypto-price(symbol: string)");
    expect(out).not.toContain("didn't closely keyword-match");
    expect(discovered.has("crypto-price")).toBe(true);
  });

  it("splits hyphenated 'crypto-tools' and normalizes plural 'tools' -> 'tool'", async () => {
    const { out, discovered } = await runRanking({ query: "crypto-tools" });
    expect(out).toContain("Top ");
    expect(out).toContain("- crypto-toolkit(wallet: string)");
    expect(out).not.toContain("didn't closely keyword-match");
    expect(discovered.has("crypto-toolkit")).toBe(true);
  });

  it("splits camelCase 'withTools' and normalizes plural 'tools' -> 'tool'", async () => {
    const { out, discovered } = await runRanking({ query: "withTools" });
    expect(out).toContain("Top ");
    expect(out).toContain("- configure-tools(names: array)");
    expect(out).not.toContain("didn't closely keyword-match");
    expect(discovered.has("configure-tools")).toBe(true);
  });

  it("marks alreadyVisible tools [already callable] and never labels them as not loaded", async () => {
    const visible = new Set(["crypto-price", "web-search"]);
    const { out } = await runRanking({}, { alreadyVisible: () => visible });
    expect(out).toContain("- crypto-price: Get current crypto prices for a coin symbol like BTC or ETH. [already callable]");
    expect(out).toContain("- web-search: Search the web and return the top results for a query. [already callable]");
    // Only the 2 non-visible tools should be counted as not loaded.
    expect(out).toContain("2 tool(s) shown as \"- name: purpose\" are listed by name only, not loaded.");

    // When ALL tools are already visible, loadHint must not claim any tool is not loaded.
    const allVisible = new Set(RANKING_CATALOG.map((t) => t.name));
    const allVisRes = await runRanking({}, { alreadyVisible: () => allVisible });
    expect(allVisRes.out).toContain("[already callable]");
    expect(allVisRes.out).not.toContain("listed by name only, not loaded");
  });

  it("keeps miss fallback compact when alreadyVisible covers a large catalog", async () => {
    const largeVisibleCatalog: DiscoverableTool[] = Array.from({ length: 30 }, (_, i) => ({
      name: `visible-tool-${i}`,
      description: `Detailed capability description number ${i} with plenty of context words explaining usage and edge cases for the model.`,
      parameters: [{ name: "input", type: "string", required: true }],
    }));
    const visible = new Set(largeVisibleCatalog.map((t) => t.name));
    const { out, discovered } = await runRanking(
      { query: "nonexistent quantum capability" },
      { alreadyVisible: () => visible },
      largeVisibleCatalog,
    );
    expect(discovered.size).toBe(0);
    expect(out).toContain("Already callable tools (30):");
    expect(out).toContain("visible-tool-0");
    expect(out).toContain("visible-tool-29");
    expect(out).not.toContain("Detailed capability description");
    expect(out).not.toContain("listed by name only, not loaded");
    expect(out.length).toBeLessThan(1_500);
  });

  it("reports disabled built-ins honestly when unlistedTools matches a missed query", async () => {
    const disabledBuiltins: DiscoverableTool[] = [
      {
        name: "shell-execute",
        description: "Execute a shell command in the workspace terminal.",
        parameters: [{ name: "command", type: "string", required: true }],
      },
      {
        name: "file-read",
        description: "Read the contents of a file from disk.",
        parameters: [{ name: "path", type: "string", required: true }],
      },
    ];
    const { out, discovered } = await runRanking(
      { query: "read file from disk" },
      { unlistedTools: () => disabledBuiltins },
    );
    expect(discovered.size).toBe(0);
    expect(out).toContain("file-read is a built-in tool not enabled in this posture");
    expect(out).not.toContain("shell-execute is a built-in tool not enabled in this posture");

    // When a permitted catalog tool matches confidently, unlistedTools are not surfaced.
    const matched = await runRanking(
      { query: "crypto price" },
      { unlistedTools: () => disabledBuiltins },
    );
    expect(matched.out).toContain("- crypto-price(symbol: string)");
    expect(matched.out).not.toContain("not enabled in this posture");
  });

  it("keeps miss fallback compact for mixed alreadyVisible + deferred tools and marks matched visible tools [already callable]", async () => {
    const visible = new Set(["crypto-price", "web-search"]);
    const miss = await runRanking(
      { query: "nonexistent quantum capability" },
      { alreadyVisible: () => visible },
    );
    expect(miss.out).toContain("Already callable tools (2): crypto-price, web-search");
    expect(miss.out).toContain("- crypto-toolkit:");
    expect(miss.out).toContain("- configure-tools:");
    expect(miss.out).toContain('2 tool(s) shown as "- name: purpose" are listed by name only, not loaded.');

    const hit = await runRanking(
      { query: "crypto price" },
      { alreadyVisible: () => visible },
    );
    expect(hit.out).toContain("- crypto-price(symbol: string) — Get current crypto prices for a coin symbol like BTC or ETH. [already callable]");
  });

  it("splits underscore/slash/camelCase tokens and normalizes plurals without mangling exceptions", () => {
    expect(splitQuerySubtokens("crypto-tools")).toEqual(["crypto", "tools"]);
    expect(splitQuerySubtokens("withTools")).toEqual(["with", "tools"]);
    expect(splitQuerySubtokens("btc_ticker")).toEqual(["btc", "ticker"]);
    expect(splitQuerySubtokens("crypto/quotes")).toEqual(["crypto", "quotes"]);

    expect(singularizeToken("prices")).toBe("price");
    expect(singularizeToken("tools")).toBe("tool");
    expect(singularizeToken("markets")).toBe("market");
    expect(singularizeToken("quotes")).toBe("quote");
    expect(singularizeToken("tickers")).toBe("ticker");
    expect(singularizeToken("status")).toBe("status");
    expect(singularizeToken("bus")).toBe("bus");
    expect(singularizeToken("plus")).toBe("plus");
    expect(singularizeToken("this")).toBe("this");
    expect(singularizeToken("class")).toBe("class");
    expect(singularizeToken("pass")).toBe("pass");
    expect(singularizeToken("process")).toBe("process");
  });

  it("surfaces load_mcp_server and notes matching hyphenated lazy server for MCP queries (01MBAAMG9W)", async () => {
    const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
    const catalog: DiscoverableTool[] = [
      {
        name: "web-search",
        description: "Search and browse web documentation.",
        parameters: [{ name: "query", type: "string", required: true }],
      },
      {
        name: "http-get",
        description: "Fetch documentation pages over HTTP.",
        parameters: [{ name: "url", type: "string", required: true }],
      },
      {
        name: "load_mcp_server",
        description: "Connect an MCP server.",
        parameters: [{ name: "server", type: "string", required: true }],
      },
    ];
    const handler = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => catalog,
      discoveredRef,
      availableLazyServers: () => [
        {
          name: "reactive-agents-docs",
          toolCount: 6,
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
        },
        {
          name: "airbnb",
          toolCount: 4,
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
        },
      ],
    });

    const out = String(
      await Effect.runPromise(
        handler({ query: "reactive-agents-docs MCP documentation search browse" }),
      ),
    );
    const discovered = await Effect.runPromise(Ref.get(discoveredRef));
    expect(out).toContain("load_mcp_server");
    expect(out).toContain("reactive-agents-docs");
    expect(out).not.toContain("Lazy MCP server 'airbnb'");
    expect(discovered.has("load_mcp_server")).toBe(true);

    // Underscore wire variant of a hyphenated lazy server name without 'mcp' also surfaces load_mcp_server.
    const ref2 = await Effect.runPromise(Ref.make(new Set<string>()));
    const handler2 = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => catalog,
      discoveredRef: ref2,
      availableLazyServers: () => [
        {
          name: "reactive-agents-docs",
          toolCount: 6,
          loadToolName: "load_mcp_server",
          loadToolParam: "server",
        },
      ],
    });
    const out2 = String(await Effect.runPromise(handler2({ query: "reactive_agents_docs" })));
    expect(out2).toContain("load_mcp_server");
    expect(out2).toContain("reactive-agents-docs");
    expect((await Effect.runPromise(Ref.get(ref2))).has("load_mcp_server")).toBe(true);

    // MCP terms ('mcp', 'server', 'connect', 'load') reliably surface load_mcp_server when offered.
    for (const term of ["mcp", "server", "connect", "load"]) {
      const refTerm = await Effect.runPromise(Ref.make(new Set<string>()));
      const h = makeDiscoverToolsHandler({
        getAllToolDefinitions: () => catalog,
        discoveredRef: refTerm,
      });
      const res = String(await Effect.runPromise(h({ query: `${term} documentation` })));
      expect(res).toContain("load_mcp_server");
      expect((await Effect.runPromise(Ref.get(refTerm))).has("load_mcp_server")).toBe(true);
    }
  });
});
