// Seam pins: memory never stores, and never recalls into a turn, blocked
// empty-argument tool-gate refusal messages (cortex trace investigation,
// item 97). One deterministic classifier guards both boundaries while leaving
// legitimate prose, genuine tool execution errors, and domain facts intact.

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
  isToolGateRefusal,
  containsToolGateRefusal,
  stripToolGateRefusals,
} from "../src/index.js";
import type { MemoryLLM, MemoryId, SemanticEntry } from "../src/index.js";

const PER_CALL_REFUSAL =
  "shell-execute was not run: it had no arguments (required: command).";
const WRAPPED_REFUSAL =
  "Tool file-read: file-read was not run: it had no arguments (required: path).";
const BATCH_GUIDANCE =
  'Your last calls had no arguments, so none ran: call shell-execute with command, e.g. shell-execute({"command":"<command>"}).';
const REAL_TOOL_ERROR =
  "Error: ENOENT: no such file or directory, open '/tmp/missing.txt'.";
const EXIT_CODE_ERROR = "Command exited with code 1: permission denied.";
const HTTP_ERROR = "HTTP 404 Not Found when fetching /api/users/42.";
const DOMAIN_FACT = "The API rate limit is 100 requests per minute.";

describe("isToolGateRefusal", () => {
  it.each([
    PER_CALL_REFUSAL,
    WRAPPED_REFUSAL,
    BATCH_GUIDANCE,
    "todo was not run: it had no arguments (required: action, items).",
    "Tool mcp/fs.list: mcp/fs.list was not run: it had no arguments (required: dir).",
    "web-search was not run: it had no arguments",
    'Your last calls had no arguments, so none ran: call todo with action, e.g. todo({"action":"list"}).',
    "Observed that shell-execute was not run: it had no arguments (required: command).",
  ])("flags a blocked empty-arg tool-gate refusal: %s", (s) => {
    expect(isToolGateRefusal(s)).toBe(true);
  });

  it.each([
    "The migration was not run in staging.",
    "The helper takes no arguments.",
    "The script was not run because it had no arguments in the config file.",
    REAL_TOOL_ERROR,
    EXIT_CODE_ERROR,
    HTTP_ERROR,
    "Tool shell-execute returned exit code 127: command not found.",
    "Result: listed 14 files in /home/user/projects.",
    "My last calls timed out after 30 seconds.",
    "Your last calls succeeded with 0 warnings.",
    DOMAIN_FACT,
    "The user prefers TypeScript over JavaScript for new projects.",
  ])("keeps legitimate prose, real tool errors, and domain facts: %s", (s) => {
    expect(isToolGateRefusal(s)).toBe(false);
  });
});

describe("containsToolGateRefusal & stripToolGateRefusals", () => {
  it("detects refusal inside multi-sentence text", () => {
    expect(containsToolGateRefusal(`Task started. ${PER_CALL_REFUSAL} Done.`)).toBe(true);
    expect(containsToolGateRefusal(`Task started. ${REAL_TOOL_ERROR} Done.`)).toBe(false);
  });

  it("strips only the refusal sentence and keeps real facts in mixed content", () => {
    const mixed = `Task started. ${WRAPPED_REFUSAL} ${DOMAIN_FACT}`;
    const res = stripToolGateRefusals(mixed);
    expect(res.removed).toBe(1);
    expect(res.text).toBe(`Task started. ${DOMAIN_FACT}`);
  });

  it("keeps batch guidance intact across e.g. when stripping", () => {
    const mixed = `Before call. ${BATCH_GUIDANCE} After call.`;
    const res = stripToolGateRefusals(mixed);
    expect(res.removed).toBe(1);
    expect(res.text).toBe("Before call. After call.");
    expect(res.text).not.toContain('shell-execute({"command"');
  });

  it("leaves clean text untouched with removed = 0", () => {
    const clean = `${REAL_TOOL_ERROR} ${DOMAIN_FACT}`;
    const res = stripToolGateRefusals(clean);
    expect(res.removed).toBe(0);
    expect(res.text).toBe(clean);
  });
});

const contents = (entries: readonly SemanticEntry[]): string[] => entries.map((e) => e.content);

describe("extraction boundary", () => {
  const conversation = [
    { role: "user", content: "Check the server logs and confirm the API rate limit." },
    {
      role: "assistant",
      content: `${PER_CALL_REFUSAL} ${BATCH_GUIDANCE} ${DOMAIN_FACT}`,
    },
  ];

  it("Tier 1 semantic extraction drops refusals and keeps domain facts", async () => {
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("a1", conversation)),
        Effect.provide(MemoryExtractorLive),
      ),
    );
    const text = contents(entries).join("\n");
    expect(text).not.toContain("was not run: it had no arguments");
    expect(text).not.toContain("Your last calls had no arguments");
    expect(text).toContain("API rate limit");
  });

  it("Tier 2 semantic extraction drops LLM-extracted refusals and keeps real facts", async () => {
    const llm: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            { content: PER_CALL_REFUSAL, importance: 0.9, tags: ["tool"] },
            { content: BATCH_GUIDANCE, importance: 0.8, tags: ["tool"] },
            { content: DOMAIN_FACT, importance: 0.7, tags: ["api"] },
          ]),
        }),
    };
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("a1", conversation)),
        Effect.provide(MemoryExtractorTier2Live(llm)),
      ),
    );
    expect(contents(entries)).toEqual([DOMAIN_FACT]);
  });

  it("Tier 2 semantic extraction returns empty when all LLM-extracted entries are refusals", async () => {
    const llm: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            { content: PER_CALL_REFUSAL, importance: 0.9, tags: ["tool"] },
            { content: WRAPPED_REFUSAL, importance: 0.9, tags: ["tool"] },
          ]),
        }),
    };
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("a1", conversation)),
        Effect.provide(MemoryExtractorTier2Live(llm)),
      ),
    );
    expect(entries).toEqual([]);
  });

  it("Tier 1 episodic extraction strips refusal sentences and skips empty remnants", async () => {
    const messages = [
      { role: "tool", content: WRAPPED_REFUSAL },
      { role: "tool", content: `Ok. ${PER_CALL_REFUSAL}` }, // remaining "Ok." < 10 chars
      { role: "assistant", content: `Step 1. ${BATCH_GUIDANCE} ${REAL_TOOL_ERROR}` },
    ];
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractEpisodic("a1", messages)),
        Effect.provide(MemoryExtractorLive),
      ),
    );
    expect(entries.length).toBe(1);
    expect(entries[0]!.content).toBe(`Step 1. ${REAL_TOOL_ERROR}`);
  });

  it("Tier 2 episodic extraction strips refusal sentences and skips empty remnants", async () => {
    const llm: MemoryLLM = {
      complete: () => Effect.succeed({ content: "[]" }),
    };
    const messages = [
      { role: "tool", content: PER_CALL_REFUSAL },
      { role: "assistant", content: `${WRAPPED_REFUSAL} ${DOMAIN_FACT}` },
    ];
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractEpisodic("a1", messages)),
        Effect.provide(MemoryExtractorTier2Live(llm)),
      ),
    );
    expect(entries.length).toBe(1);
    expect(entries[0]!.content).toBe(DOMAIN_FACT);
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

  it("bootstrap, recall events, searchSemantic and searchEpisodic filter/scrub stored refusals while keeping real errors and facts", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-toolgate-"));
    const layer = createMemoryLayer("1", { agentId: "a1", dbPath: path.join(dir, "m.db") }).pipe(
      Layer.provideMerge(EventBusLive),
    );

    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          const seen: AgentEvent[] = [];
          yield* eb.on("MemoryRecalled", (e) => Effect.sync(() => void seen.push(e)));

          const semantic = yield* SemanticMemoryService;
          yield* semantic.store(entry("gate-1", PER_CALL_REFUSAL, 1));
          yield* semantic.store(entry("gate-2", WRAPPED_REFUSAL, 0.95));
          yield* semantic.store(entry("gate-3", BATCH_GUIDANCE, 0.9));
          yield* semantic.store(entry("err-1", REAL_TOOL_ERROR, 0.6));
          yield* semantic.store(entry("fact-1", DOMAIN_FACT, 0.5));

          const episodic = yield* EpisodicMemoryService;
          yield* episodic.log({
            id: "ep-mixed" as MemoryId,
            agentId: "a1",
            date: "2026-12-20",
            content: `Task: check logs. ${WRAPPED_REFUSAL} ${DOMAIN_FACT}`,
            eventType: "task-completed",
            createdAt: new Date(),
          });
          yield* episodic.log({
            id: "ep-only-gate" as MemoryId,
            agentId: "a1",
            date: "2026-12-20",
            content: PER_CALL_REFUSAL,
            eventType: "task-completed",
            createdAt: new Date(),
          });

          const boot = yield* (yield* MemoryService).bootstrap("a1", "task-1");
          const searchSvc = yield* MemorySearchService;
          const semFound = yield* searchSvc.searchSemantic({
            query: "arguments",
            agentId: "a1",
            limit: 10,
          });
          const epFound = yield* searchSvc.searchEpisodic({
            query: "arguments",
            agentId: "a1",
            limit: 10,
          });
          const errFound = yield* searchSvc.searchSemantic({
            query: "ENOENT",
            agentId: "a1",
            limit: 10,
          });
          return { boot, semFound, epFound, errFound, seen };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(out.boot.semanticContext).not.toContain("was not run: it had no arguments");
    expect(out.boot.semanticContext).not.toContain("Your last calls had no arguments");
    expect(out.boot.semanticContext).toContain("API rate limit");
    expect(out.boot.semanticContext).toContain("ENOENT");

    expect(out.boot.recentEpisodes.map((e) => String(e.id))).toEqual(["ep-mixed"]);
    expect(out.boot.recentEpisodes[0]!.content).toBe(`Task: check logs. ${DOMAIN_FACT}`);

    const recalledIds = out.seen.flatMap((e) =>
      e._tag === "MemoryRecalled" ? e.items.map((i) => i.id) : [],
    );
    expect(recalledIds).not.toContain("gate-1");
    expect(recalledIds).not.toContain("gate-2");
    expect(recalledIds).not.toContain("gate-3");
    expect(recalledIds).toContain("err-1");
    expect(recalledIds).toContain("fact-1");

    expect(out.semFound.map((e) => String(e.id))).toEqual([]);
    expect(out.errFound.map((e) => String(e.id))).toEqual(["err-1"]);

    expect(out.epFound.map((e) => String(e.id))).toEqual(["ep-mixed"]);
    expect(out.epFound[0]!.content).not.toContain("was not run: it had no arguments");
    expect(out.epFound[0]!.content).toContain(DOMAIN_FACT);
  });

  it("searchVector (Tier 2 KNN) drops tool-gate refusals before taking top N", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-toolgate-vec-"));
    const layer = createMemoryLayer("1", {
      agentId: "a1",
      dbPath: path.join(dir, "m.db"),
    });
    const ids = await Effect.runPromise(
      Effect.gen(function* () {
        const semantic = yield* SemanticMemoryService;
        yield* semantic.store({ ...entry("gate-1", PER_CALL_REFUSAL, 1), embedding: [1, 0, 0] });
        yield* semantic.store({ ...entry("gate-2", BATCH_GUIDANCE, 1), embedding: [0.95, 0.05, 0] });
        yield* semantic.store({ ...entry("fact-near", DOMAIN_FACT, 0.5), embedding: [0.9, 0.1, 0] });
        yield* semantic.store({ ...entry("err-far", REAL_TOOL_ERROR, 0.5), embedding: [0, 0.1, 0.9] });
        const found = yield* (yield* MemorySearchService).searchVector([1, 0, 0], "a1", 2);
        return found.map((e) => String(e.id));
      }).pipe(Effect.provide(layer)),
    );
    expect(ids).toEqual(["fact-near", "err-far"]);
  });
});
