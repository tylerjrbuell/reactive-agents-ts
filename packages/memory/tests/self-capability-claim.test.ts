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
