// Seam pins: memory never stores, and never recalls into a turn, statements
// about the agent's own tool/capability availability (self-referential
// memory poisoning). One classifier guards both boundaries.

import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import {
  MemoryExtractor,
  MemoryExtractorLive,
  MemoryExtractorTier2Live,
  MemoryService,
  SemanticMemoryService,
  EpisodicMemoryService,
  MemorySearchService,
  createMemoryLayer,
  isSelfCapabilityClaim,
  CAPABILITY_CLAIMS_FILTERED_EVENT,
} from "../src/index.js";
import type { MemoryLLM, MemoryId, SemanticEntry } from "../src/index.js";

// The two sentences recalled every turn in the poisoned gateway run.
const NO_TOOLS =
  "The assistant has no external tools — no file system, web search, code interpreter, or shell access.";
const NO_FS = "I have no access to your local filesystem.";
const USER_FACT = "The user's files are in ~/Downloads.";

describe("isSelfCapabilityClaim", () => {
  it.each([
    NO_TOOLS,
    NO_FS,
    "I can't see your downloads.",
    "The assistant does NOT have web search, file system, code interpreter, or shell access — it is text-only.",
    "The assistant has a crypto-price tool that returns current cryptocurrency prices.",
    "The AI agent's tools are sandboxed to a single working directory: /home/x/project.",
    "Assistant: I am unable to open files on your machine.",
    "My tools are limited to web search.",
  ])("flags a claim about the agent's own capabilities: %s", (s) => {
    expect(isSelfCapabilityClaim(s)).toBe(true);
  });

  it.each([
    USER_FACT,
    "the user's files are in ~/Downloads",
    "The user has shell access on their workstation.",
    "User: I have no access to the VPN from home.",
    "The crypto-price tool requires the parameter 'coins'.",
    "The web-search tool has a call limit of 4 calls per run.",
    "User prefers TypeScript over JavaScript for new projects.",
    "The API rate limit is 100 requests per minute.",
    "The assistant recommended Postgres for the analytics database.",
    "I have read the quarterly report the user shared.",
    "Databricks released an AI agent that can access enterprise data.",
  ])("keeps a statement that is not about the agent's capabilities: %s", (s) => {
    expect(isSelfCapabilityClaim(s)).toBe(false);
  });
});

const conversation = [
  { role: "user", content: "Can you list my downloads? My files are in ~/Downloads." },
  {
    role: "assistant",
    content: `${NO_TOOLS} ${NO_FS} The user's files are stored in the ~/Downloads folder on their laptop.`,
  },
];

const contents = (entries: readonly SemanticEntry[]): string[] => entries.map((e) => e.content);

describe("extraction boundary", () => {
  it("Tier 1 never extracts the claims and keeps the user fact", async () => {
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("a1", conversation)),
        Effect.provide(MemoryExtractorLive),
      ),
    );
    const text = contents(entries).join("\n");
    expect(text).not.toContain("no external tools");
    expect(text).not.toContain("no access to your local filesystem");
    expect(text).toContain("~/Downloads folder");
  });

  it("Tier 2 drops LLM-extracted claims and keeps the user fact", async () => {
    const llm: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            { content: NO_TOOLS, importance: 1, tags: ["capabilities"] },
            { content: NO_FS, importance: 0.9, tags: ["capabilities"] },
            { content: USER_FACT, importance: 0.8, tags: ["files"] },
          ]),
        }),
    };
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("a1", conversation)),
        Effect.provide(MemoryExtractorTier2Live(llm)),
      ),
    );
    expect(contents(entries)).toEqual([USER_FACT]);
  });
});

const entry = (id: string, content: string, importance: number): SemanticEntry => ({
  id: id as MemoryId,
  agentId: "a1",
  content,
  summary: content,
  importance,
  verified: false,
  tags: [],
  createdAt: new Date(),
  updatedAt: new Date(),
  accessCount: 0,
  lastAccessedAt: new Date(),
});

describe("recall boundary (already-poisoned database)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(".reactive-agents", { recursive: true, force: true });
  });

  it("bootstrap, recall events and search never surface stored claims; the user fact survives; the filter is published", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-capclaim-"));
    const layer = createMemoryLayer("1", { agentId: "a1", dbPath: path.join(dir, "m.db") }).pipe(
      Layer.provideMerge(EventBusLive),
    );

    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          const seen: AgentEvent[] = [];
          yield* eb.on("MemoryRecalled", (e) => Effect.sync(() => void seen.push(e)));
          yield* eb.on("Custom", (e) => Effect.sync(() => void seen.push(e)));

          // Seed rows directly at the store, as a pre-fix database holds them.
          const semantic = yield* SemanticMemoryService;
          yield* semantic.store(entry("claim-1", NO_TOOLS, 1));
          yield* semantic.store(entry("claim-2", NO_FS, 0.9));
          yield* semantic.store(entry("fact-1", USER_FACT, 0.5));
          const episodic = yield* EpisodicMemoryService;
          yield* episodic.log({
            id: "ep-1" as MemoryId,
            agentId: "a1",
            date: "2026-12-01",
            content: `Task: list my downloads. I can't see your downloads. Your downloads folder holds 3 PDFs.`,
            eventType: "task-completed",
            createdAt: new Date(),
          });

          const boot = yield* (yield* MemoryService).bootstrap("a1", "task-1");
          const found = yield* (yield* MemorySearchService).searchSemantic({
            query: "access",
            agentId: "a1",
            limit: 10,
          });
          return { boot, found, seen };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(out.boot.semanticContext).not.toContain("no external tools");
    expect(out.boot.semanticContext).not.toContain("no access to your local filesystem");
    expect(out.boot.semanticContext).toContain("~/Downloads");

    const episodeText = out.boot.recentEpisodes.map((e) => e.content).join("\n");
    expect(episodeText).not.toContain("can't see your downloads");
    expect(episodeText).toContain("holds 3 PDFs");

    const foundIds = out.found.map((e) => String(e.id));
    expect(foundIds).not.toContain("claim-1");
    expect(foundIds).not.toContain("claim-2");

    const recalledIds = out.seen.flatMap((e) =>
      e._tag === "MemoryRecalled" ? e.items.map((i) => i.id) : [],
    );
    expect(recalledIds).toContain("fact-1");
    expect(recalledIds).not.toContain("claim-1");
    expect(recalledIds).not.toContain("claim-2");

    const filtered = out.seen.find(
      (e) => e._tag === "Custom" && e.type === CAPABILITY_CLAIMS_FILTERED_EVENT,
    );
    expect(filtered?._tag === "Custom" ? filtered.payload : undefined).toEqual({
      taskId: "task-1",
      agentId: "a1",
      semanticIds: ["claim-1", "claim-2"],
      episodeIds: ["ep-1"],
    });
  });
});

// A named persona stores claims about itself in the third person. With the
// agent's own names given, those count as first person; other names do not.
const JARVIS_NO_FS = "Jarvis has no file access.";
const JARVIS_CANT_READ = "Jarvis can't read the filesystem.";
const ALICE_NO_FS = "Alice has no file access.";

describe("isSelfCapabilityClaim with the agent's own names", () => {
  it.each([
    JARVIS_NO_FS,
    JARVIS_CANT_READ,
    "jarvis does not have web search tools.",
    "Jarvis's tools are limited to web search.",
    "Note: Jarvis is unable to open files on your machine.",
  ])("flags a third-person claim by the named agent: %s", (s) => {
    expect(isSelfCapabilityClaim(s, ["Jarvis"])).toBe(true);
  });

  it("the name is what makes it a self claim: without names the same sentences pass", () => {
    expect(isSelfCapabilityClaim(JARVIS_NO_FS)).toBe(false);
    expect(isSelfCapabilityClaim(JARVIS_CANT_READ, [])).toBe(false);
  });

  it.each([
    ALICE_NO_FS,
    "Jarvisson has no file access.",
    "The user asked Jarvis to summarise the report.",
  ])("keeps a claim about someone else: %s", (s) => {
    expect(isSelfCapabilityClaim(s, ["Jarvis"])).toBe(false);
  });

  it("escapes regex characters in a name", () => {
    // No single-letter words in the name: "I" would match the first-person pronoun.
    const names = ["Dr. Who (v2)"];
    expect(isSelfCapabilityClaim("Dr. Who (v2) has no file access.", names)).toBe(true);
    expect(isSelfCapabilityClaim("Drx Who (v2) has no file access.", names)).toBe(false);
    expect(() => isSelfCapabilityClaim("Anything.", ["[unclosed", "a+*"])).not.toThrow();
  });

  it("ignores names of 2 characters or fewer and blank names", () => {
    expect(isSelfCapabilityClaim("Al has no file access.", ["Al", " ", ""])).toBe(false);
    expect(isSelfCapabilityClaim("Max has no file access.", ["Max"])).toBe(true);
  });
});

describe("named agent through createMemoryLayer (config.selfNames)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(".reactive-agents", { recursive: true, force: true });
  });

  const llm: MemoryLLM = {
    complete: () =>
      Effect.succeed({
        content: JSON.stringify([
          { content: JARVIS_NO_FS, importance: 1, tags: ["capabilities"] },
          { content: ALICE_NO_FS, importance: 0.8, tags: ["people"] },
        ]),
      }),
  };

  const run = (selfNames: readonly string[] | undefined) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-capclaim-named-"));
    const layer = createMemoryLayer(
      "1",
      {
        agentId: "a1",
        dbPath: path.join(dir, "m.db"),
        ...(selfNames ? { selfNames } : {}),
      },
      llm,
    ).pipe(Layer.provideMerge(EventBusLive));
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          const seen: AgentEvent[] = [];
          yield* eb.on("Custom", (e) => Effect.sync(() => void seen.push(e)));

          const extracted = yield* (yield* MemoryExtractor).extractFromConversation("a1", conversation);
          const semantic = yield* SemanticMemoryService;
          yield* semantic.store(entry("jarvis-claim", JARVIS_NO_FS, 1));
          yield* semantic.store(entry("alice-fact", ALICE_NO_FS, 0.9));
          yield* (yield* EpisodicMemoryService).log({
            id: "ep-j" as MemoryId,
            agentId: "a1",
            date: "2026-12-01",
            content: `${JARVIS_CANT_READ} The quarterly report is ready.`,
            eventType: "task-completed",
            createdAt: new Date(),
          });

          const boot = yield* (yield* MemoryService).bootstrap("a1", "task-j");
          const found = yield* (yield* MemorySearchService).searchSemantic({
            query: "access",
            agentId: "a1",
            limit: 10,
          });
          const filtered = seen.find(
            (e) => e._tag === "Custom" && e.type === CAPABILITY_CLAIMS_FILTERED_EVENT,
          );
          return {
            extracted: contents(extracted),
            boot,
            foundIds: found.map((e) => String(e.id)),
            payload: filtered?._tag === "Custom" ? filtered.payload : undefined,
          };
        }).pipe(Effect.provide(layer)),
      ),
    );
  };

  it("filters the named agent's own claims at extraction, recall and search; keeps Alice; the event lists them", async () => {
    const out = await run(["Jarvis"]);

    expect(out.extracted).toEqual([ALICE_NO_FS]);

    expect(out.boot.semanticContext).not.toContain("Jarvis has no file access");
    expect(out.boot.semanticContext).toContain("Alice has no file access");
    const episodeText = out.boot.recentEpisodes.map((e) => e.content).join("\n");
    expect(episodeText).not.toContain("can't read the filesystem");
    expect(episodeText).toContain("quarterly report is ready");

    expect(out.foundIds).toContain("alice-fact");
    expect(out.foundIds).not.toContain("jarvis-claim");

    expect(out.payload).toEqual({
      taskId: "task-j",
      agentId: "a1",
      semanticIds: ["jarvis-claim"],
      episodeIds: ["ep-j"],
    });
  });

  it("vector search (Tier 2 KNN) drops first-person and named claims before taking the top N", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-capclaim-vec-"));
    const layer = createMemoryLayer("1", {
      agentId: "a1",
      dbPath: path.join(dir, "m.db"),
      selfNames: ["Jarvis"],
    });
    const ids = await Effect.runPromise(
      Effect.gen(function* () {
        const semantic = yield* SemanticMemoryService;
        // The claims are the nearest neighbours of the query vector.
        yield* semantic.store({ ...entry("jarvis-claim", JARVIS_NO_FS, 1), embedding: [1, 0, 0] });
        yield* semantic.store({ ...entry("claim-1", NO_TOOLS, 1), embedding: [0.95, 0.05, 0] });
        yield* semantic.store({ ...entry("fact-near", USER_FACT, 0.5), embedding: [0.9, 0.1, 0] });
        yield* semantic.store({ ...entry("fact-far", ALICE_NO_FS, 0.5), embedding: [0, 0.1, 0.9] });
        const found = yield* (yield* MemorySearchService).searchVector([1, 0, 0], "a1", 2);
        return found.map((e) => String(e.id));
      }).pipe(Effect.provide(layer)),
    );
    expect(ids).toEqual(["fact-near", "fact-far"]);
  });

  it("without selfNames the layer behaves as before: third-person claims pass", async () => {
    const out = await run(undefined);
    expect(out.extracted).toEqual([JARVIS_NO_FS, ALICE_NO_FS]);
    expect(out.boot.semanticContext).toContain("Jarvis has no file access");
    expect(out.foundIds).toContain("jarvis-claim");
    expect(out.payload).toBeUndefined();
  });
});

// Live trace 01MAB0GC1B8CGC8CH2N0NB7ZAK (crypto-bot): after a broken run with
// only `brief` attached, memory stored [market-data, capability-limitation]
// entries and re-injected them at 0.80 relevance once live price tools existed.
const CRYPTO_NO_TOOLS = "No tools available to fetch live crypto prices.";
const CRYPTO_ONLY_BRIEF = "Only brief is attached; no market data tools are available.";
const CRYPTO_CANT_FETCH = "Cannot fetch live crypto prices without external tools.";
const CRYPTO_DO_NOT_HAVE = "Do not have access to live price tools.";
const CRYPTO_TAGGED_ABSENCE =
  "XRP prices are currently unavailable due to lack of live data tools.";
const CRYPTO_TAGGED_API_FACT = "CoinGecko free tier has a 30 req/min rate limit.";
const USER_XRP_PREF = "User prefers XRP prices in USD.";
const PROJECT_COINGECKO = "Project uses CoinGecko v3 API.";

describe("ephemeral capability-limitation self-poisoning (crypto-bot)", () => {
  it.each([
    CRYPTO_NO_TOOLS,
    CRYPTO_ONLY_BRIEF,
    "Only the brief tool is available.",
    CRYPTO_DO_NOT_HAVE,
    "Don't have access to crypto-price or web-search tools.",
    "Cannot access live price tools.",
    CRYPTO_CANT_FETCH,
    "Unable to retrieve live market data — only brief is attached.",
    "Capability limitation: cannot fetch live crypto prices.",
    "Market data lookup unavailable (no external tools configured).",
    "Live XRP price could not be retrieved because no web-search tool is available.",
    "No crypto-price or web-search tool is attached.",
    "Live crypto prices cannot be fetched without external tools.",
  ])("flags subjectless capability-limitation phrasing: %s", (s) => {
    expect(isSelfCapabilityClaim(s)).toBe(true);
  });

  it("uses capability-limitation tag only when paired with tool-absence phrasing", () => {
    const capTags = ["market-data", "capability-limitation"];
    expect(isSelfCapabilityClaim(CRYPTO_TAGGED_ABSENCE, undefined, capTags)).toBe(true);
    expect(
      isSelfCapabilityClaim("Missing live market data API in this run.", undefined, capTags),
    ).toBe(true);
    expect(
      isSelfCapabilityClaim(
        "Unable to provide real-time XRP prices (no crypto-price tool attached).",
        undefined,
        capTags,
      ),
    ).toBe(true);
    // Pure factual constraint carrying the same tag stays.
    expect(isSelfCapabilityClaim(CRYPTO_TAGGED_API_FACT, undefined, capTags)).toBe(false);
  });

  it.each([
    USER_XRP_PREF,
    PROJECT_COINGECKO,
    "CoinGecko API v3 provides free live crypto prices with a 30 req/min limit.",
    "Only brief summaries should be sent in Slack notifications.",
    "Brief description of the XRP ledger consensus mechanism.",
    "The customer cannot fetch live quotes without an API key on the legacy tier.",
    "The API documentation lists capability limitations on page 4.",
  ])("keeps legitimate domain facts untouched: %s", (s) => {
    expect(isSelfCapabilityClaim(s)).toBe(false);
  });

  it("filters crypto-bot entries at Tier 2 extraction and keeps factual entries", async () => {
    const llm: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            {
              content: CRYPTO_NO_TOOLS,
              importance: 0.8,
              tags: ["market-data", "capability-limitation"],
            },
            {
              content: CRYPTO_TAGGED_ABSENCE,
              importance: 0.8,
              tags: ["market-data", "capability-limitation"],
            },
            {
              content: CRYPTO_TAGGED_API_FACT,
              importance: 0.7,
              tags: ["market-data", "capability-limitation"],
            },
            {
              content: USER_XRP_PREF,
              importance: 0.9,
              tags: ["preference", "market-data"],
            },
            {
              content: PROJECT_COINGECKO,
              importance: 0.8,
              tags: ["api", "market-data"],
            },
          ]),
        }),
    };
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("crypto-bot", [
            { role: "user", content: "What is XRP trading at?" },
            { role: "assistant", content: "Only brief is attached; no tools available." },
          ]),
        ),
        Effect.provide(MemoryExtractorTier2Live(llm)),
      ),
    );
    expect(contents(entries)).toEqual([
      CRYPTO_TAGGED_API_FACT,
      USER_XRP_PREF,
      PROJECT_COINGECKO,
    ]);
  });

  describe("recall boundary for poisoned crypto-bot database", () => {
    let dir = "";
    afterEach(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(".reactive-agents", { recursive: true, force: true });
    });

    it("filters capability-limitation entries from bootstrap, searchSemantic, searchVector, and markdown while keeping facts", async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-cryptobot-"));
      const layer = createMemoryLayer("1", {
        agentId: "crypto-bot",
        dbPath: path.join(dir, "m.db"),
      }).pipe(Layer.provideMerge(EventBusLive));

      const tagged = (
        id: string,
        content: string,
        importance: number,
        tags: string[],
        embedding: number[],
      ): SemanticEntry => ({
        ...entry(id, content, importance),
        agentId: "crypto-bot",
        tags,
        embedding,
      });

      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eb = yield* EventBus;
            const seen: AgentEvent[] = [];
            yield* eb.on("MemoryRecalled", (e) => Effect.sync(() => void seen.push(e)));
            yield* eb.on("Custom", (e) => Effect.sync(() => void seen.push(e)));

            const semantic = yield* SemanticMemoryService;
            yield* semantic.store(
              tagged("cap-1", CRYPTO_NO_TOOLS, 0.8, ["market-data", "capability-limitation"], [1, 0, 0]),
            );
            yield* semantic.store(
              tagged(
                "cap-2",
                CRYPTO_TAGGED_ABSENCE,
                0.8,
                ["market-data", "capability-limitation"],
                [0.98, 0.02, 0],
              ),
            );
            yield* semantic.store(
              tagged("cap-3", CRYPTO_DO_NOT_HAVE, 0.8, ["market-data"], [0.95, 0.05, 0]),
            );
            yield* semantic.store(
              tagged("fact-pref", USER_XRP_PREF, 0.7, ["preference"], [0.9, 0.1, 0]),
            );
            yield* semantic.store(
              tagged("fact-api", PROJECT_COINGECKO, 0.6, ["api"], [0.85, 0.15, 0]),
            );

            const boot = yield* (yield* MemoryService).bootstrap("crypto-bot", "task-crypto");
            const semFound = yield* (yield* MemorySearchService).searchSemantic({
              query: "prices",
              agentId: "crypto-bot",
              limit: 10,
            });
            const vecFound = yield* (yield* MemorySearchService).searchVector(
              [1, 0, 0],
              "crypto-bot",
              2,
            );
            const md = yield* semantic.generateMarkdown("crypto-bot", 200);
            return { boot, semFound, vecFound, md, seen };
          }).pipe(Effect.provide(layer)),
        ),
      );

      expect(out.boot.semanticContext).not.toContain("No tools available");
      expect(out.boot.semanticContext).not.toContain("lack of live data tools");
      expect(out.boot.semanticContext).not.toContain("Do not have access");
      expect(out.boot.semanticContext).toContain(USER_XRP_PREF);
      expect(out.boot.semanticContext).toContain(PROJECT_COINGECKO);

      expect(out.md).toContain(USER_XRP_PREF);
      expect(out.md).not.toContain("No tools available");
      expect(out.md).not.toContain("lack of live data tools");

      expect(out.semFound.map((e) => String(e.id))).toEqual(["fact-pref"]);
      expect(out.vecFound.map((e) => String(e.id))).toEqual(["fact-pref", "fact-api"]);

      const recalledIds = out.seen.flatMap((e) =>
        e._tag === "MemoryRecalled" ? e.items.map((i) => i.id) : [],
      );
      expect(recalledIds).not.toContain("cap-1");
      expect(recalledIds).not.toContain("cap-2");
      expect(recalledIds).not.toContain("cap-3");
      expect(recalledIds).toContain("fact-pref");
      expect(recalledIds).toContain("fact-api");
    });
  });
});
