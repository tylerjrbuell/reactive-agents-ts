import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Either, Schema } from "effect";
import { AgentConfigSchema } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { CortexTurnPinState } from "../services/cortex-chat-extensions.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { foldCortexToolArgs, makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { createCortexOpOfferStore } from "../ops/offer-store.js";
import { getCortexOp } from "../ops/registry.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import { formatBuildAgentError } from "../services/runner-service.js";
import { CHAT_TITLE_SYSTEM_PROMPT, guardGeneratedTitle, runUtilityTitleAgent } from "../services/chat-turn-executor.js";
import { createAutonomic, listAutonomics, updateAutonomic } from "../services/autonomics.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("B2-cortex & B6-cortex: disclosure, focusedTools, and lazy MCP <server>/* allowlist", () => {
  it("keeps disclosure='discover' (and 'auto' for longHorizon) and populates focusedTools even when lazy MCP servers are enabled", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-gh", { name: "github", transport: "stdio", command: "echo", args: [] });
    replaceMcpCachedTools(db, "srv-gh", [{ toolName: "github/list_prs", description: "List PRs" }]);

    const auto = resolveToolPostureBundle({ provider: "test", toolPosture: "auto" }, db);
    expect(auto.disclosure).toBe("discover");
    expect(auto.focusedTools).toEqual(
      expect.arrayContaining(["shell-execute", "file-read", "file-write", "list-directory"]),
    );
    expect(auto.focusedTools).not.toContain("web-search");
    expect(auto.mergedTools).toEqual(
      expect.arrayContaining(["file-edit", "grep", "web-search", "github/*", "load_mcp_server"]),
    );

    const autoLong = resolveToolPostureBundle({ provider: "test", toolPosture: "auto", horizonProfile: "long" }, db);
    expect(autoLong.disclosure).toBe("auto");
    expect(autoLong.focusedTools).toEqual(
      expect.arrayContaining(["shell-execute", "file-read", "file-edit", "file-write", "grep", "list-directory", "web-search"]),
    );

    const afm = resolveToolPostureBundle({ provider: "test", toolPosture: "answer-for-me" }, db);
    expect(afm.disclosure).toBe("discover");
    expect(afm.mergedTools).toContain("github/*");
  });

  it("does NOT add <server>/* for disabled MCP servers or under read-only posture", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-gh", { name: "github", transport: "stdio", command: "echo", args: [] });
    insertMcpServer(db, "srv-off", { name: "linear", transport: "stdio", command: "echo", args: [] });
    setMcpServerEnabled(db, "srv-off", false);

    const auto = resolveToolPostureBundle({ provider: "test", toolPosture: "auto" }, db);
    expect(auto.mergedTools).toContain("github/*");
    expect(auto.mergedTools).not.toContain("linear/*");

    const ro = resolveToolPostureBundle({ provider: "test", toolPosture: "read-only" }, db);
    expect(ro.disclosure).toBe("discover");
    expect(ro.mergedTools).not.toContain("github/*");
    expect(ro.mergedTools).not.toContain("linear/*");
    expect(ro.focusedTools).toContain("shell-execute");
    expect(ro.focusedTools).toContain("file-read");
    expect(ro.focusedTools).not.toContain("file-write");
  });

  it("honors explicit rawConfig.tools.disclosure override over posture.disclosure while keeping focusedTools", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-gh", { name: "github", transport: "stdio", command: "echo", args: [] });

    const params = buildChatAgentParams({
      db,
      sessionId: "sess-b2",
      agentConfig: {
        provider: "test",
        model: "test-model",
        toolPosture: "auto",
        rawConfig: {
          tools: { disclosure: "discover" },
        },
      },
      stableAgentId: undefined,
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: undefined,
      onLazyMcpLoaded: () => {},
    });

    const cfg = cortexParamsToAgentConfig(params);
    expect(cfg.tools?.disclosure).toBe("discover");
    expect(cfg.tools?.focusedTools).toContain("shell-execute");
    expect(cfg.tools?.allowedTools).toContain("github/*");
  });
});

describe("B7-offer: offer-time semantic validation and reflex.create schema/config ergonomics", () => {
  it("documents kind='schedule' (not 'cron') in reflex.create schema description", () => {
    const op = getCortexOp("reflex.create");
    expect(op).toBeDefined();
    const astText = JSON.stringify(op!.input.ast);
    expect(astText).toContain("schedule");
    expect(astText).toContain("use schedule, not cron");
    expect(astText).toContain("eventName");
  });

  it("rejects invalid reflex.create offers in-turn without creating an Offer Card", async () => {
    const offerStore = createCortexOpOfferStore();
    const { deps, close } = makeTestCortexOpDeps({ offerStore });
    try {
      const tool = makeCortexChatTool(deps, { posture: "auto", sessionId: "sess-b7" });

    const cases: ReadonlyArray<{ label: string; input: Record<string, unknown>; expectSubstr: string }> = [
      {
        label: "event missing config.eventName",
        input: { autonomicId: "bot-1", name: "PR Watch", kind: "event" },
        expectSubstr: "eventName",
      },
      {
        label: "schedule missing cron and intervalSeconds",
        input: { autonomicId: "bot-1", name: "Daily", kind: "schedule" },
        expectSubstr: "cron",
      },
      {
        label: "schedule with invalid cron",
        input: { autonomicId: "bot-1", name: "Daily", kind: "schedule", config: { cron: "every tuesday" } },
        expectSubstr: "Invalid cron",
      },
      {
        label: "legacy kind='cron'",
        input: { autonomicId: "bot-1", name: "Daily", kind: "cron", config: { cron: "0 9 * * *" } },
        expectSubstr: 'Use kind "schedule"',
      },
      {
        label: "delta_poll missing url",
        input: { autonomicId: "bot-1", name: "Feed", kind: "delta_poll", config: {} },
        expectSubstr: "deltaPoll.url",
      },
      {
        label: "mcp_poll missing serverId",
        input: { autonomicId: "bot-1", name: "MCP", kind: "mcp_poll", config: { mcpPoll: { toolName: "list" } } },
        expectSubstr: "mcpPoll.serverId",
      },
      {
        label: "local_watch missing paths",
        input: { autonomicId: "bot-1", name: "Watch", kind: "local_watch", config: { localWatch: { paths: [] } } },
        expectSubstr: "localWatch.paths",
      },
    ];

    for (const c of cases) {
      const outcome = await Effect.runPromise(
        Effect.either(tool.handler({ op: "reflex.create", offer: true, input: c.input })),
      );
      expect(Either.isLeft(outcome), c.label).toBe(true);
      if (Either.isLeft(outcome)) {
        expect(outcome.left.message, c.label).toContain(c.expectSubstr);
      }
    }
      expect(offerStore.list().length).toBe(0);
    } finally {
      close();
    }
  });

  it("folds top-level eventName and cron shorthands into config on reflex.create offer and execution", async () => {
    const offerStore = createCortexOpOfferStore();
    const { deps, db, close } = makeTestCortexOpDeps({ offerStore });
    try {
      await createAutonomic(db, deps.gateway, { id: "watcher", name: "Watcher" });
      const tool = makeCortexChatTool(deps, { posture: "auto", sessionId: "sess-b7-fold" });

      const evOffer = (await Effect.runPromise(
        tool.handler({
          op: "reflex.create",
          offer: true,
          input: { autonomicId: "watcher", name: "On PR", kind: "event", eventName: "github.pr.opened" },
        }),
      )) as { offered: boolean; offerId: string };
      expect(evOffer.offered).toBe(true);

      const accepted = await offerStore.accept(evOffer.offerId, deps);
      expect(accepted.ok).toBe(true);
      if (accepted.ok) {
        const trig = (accepted.result as { trigger: { config: { eventName?: string } } }).trigger;
        expect(trig.config.eventName).toBe("github.pr.opened");
      }

      const schedRes = (await Effect.runPromise(
        tool.handler({
          op: "reflex.create",
          input: { autonomicId: "watcher", name: "Morning", kind: "schedule", cron: "0 9 * * 1-5" },
        }),
      )) as { trigger: { config: { cron?: string } } };
      expect(schedRes.trigger.config.cron).toBe("0 9 * * 1-5");
    } finally {
      close();
    }
  });

  it("rejects invalid autonomic.create slug ID at offer time", async () => {
    const offerStore = createCortexOpOfferStore();
    const { deps, close } = makeTestCortexOpDeps({ offerStore });
    try {
      const tool = makeCortexChatTool(deps, { posture: "auto", sessionId: "sess-b7-bot" });

      const outcome = await Effect.runPromise(
        Effect.either(tool.handler({ op: "autonomic.create", offer: true, input: { id: "Bad Slug!", name: "Bot" } })),
      );
      expect(Either.isLeft(outcome)).toBe(true);
      expect(offerStore.list().length).toBe(0);
    } finally {
      close();
    }
  });
});

describe("B3a & B3c: ParseError formatting and cortex tool flat-arg folding", () => {
  it("B3a: formats ParseResult.ParseError as a bounded 1-line message <= 500 chars", () => {
    const decoded = Schema.decodeUnknownEither(AgentConfigSchema)({
      name: "test",
      provider: "not-a-real-provider",
      tools: { disclosure: "invalid-mode" },
    });
    expect(Either.isLeft(decoded)).toBe(true);
    if (Either.isLeft(decoded)) {
      const formatted = formatBuildAgentError(decoded.left);
      expect(formatted.startsWith("Failed to build agent: ")).toBe(true);
      expect(formatted).not.toContain("\n");
      expect(formatted.length).toBeLessThanOrEqual(530);
      expect(formatted.length).toBeLessThan(String(decoded.left).length);
    }

    const huge = formatBuildAgentError(new Error("x".repeat(2000)));
    expect(huge.length).toBeLessThanOrEqual("Failed to build agent: ".length + 500);
    expect(huge.endsWith("…")).toBe(true);
  });

  it("B3c: folds stray top-level keys into input when args.input is absent, and errors when args.input is present", async () => {
    const folded = foldCortexToolArgs({ op: "autonomic.get", botId: "alpha" });
    expect(folded.ok).toBe(true);
    if (folded.ok) {
      expect(folded.args).toEqual({ op: "autonomic.get", input: { botId: "alpha" } });
    }

    const conflict = foldCortexToolArgs({ op: "autonomic.get", input: {}, botId: "alpha" });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error).toBe('Wrap operation fields inside "input": { ... }');
    }

    const { deps, db, close } = makeTestCortexOpDeps();
    try {
      await createAutonomic(db, deps.gateway, { id: "alpha", name: "Alpha Bot" });
      const tool = makeCortexChatTool(deps, { posture: "auto" });

      // Flat args work end-to-end through the wrapped tool handler.
      const got = (await Effect.runPromise(tool.handler({ op: "autonomic.get", botId: "alpha" }))) as {
        bot: { id: string; name: string };
      };
      expect(got.bot.id).toBe("alpha");

      // Mixing input and stray top-level keys returns the explicit hint.
      const mixed = await Effect.runPromise(
        Effect.either(tool.handler({ op: "autonomic.get", input: {}, botId: "alpha" })),
      );
      expect(Either.isLeft(mixed)).toBe(true);
      if (Either.isLeft(mixed)) {
        expect(mixed.left.message).toBe('Wrap operation fields inside "input": { ... }');
      }
    } finally {
      close();
    }
  });
});

describe("B5-title: title generator system prompt and length/punctuation guard", () => {
  it("guards titles against >10 words and sentence-ending punctuation while allowing concise titles", () => {
    expect(CHAT_TITLE_SYSTEM_PROMPT).toContain("conversation title generator");
    expect(CHAT_TITLE_SYSTEM_PROMPT).toContain("Never answer the user's message");

    expect(guardGeneratedTitle("MCP Server Setup Guide")).toBe("MCP Server Setup Guide");
    expect(guardGeneratedTitle('"Node.js v0.22 Release Notes"')).toBe("Node.js v0.22 Release Notes");
    expect(guardGeneratedTitle("I can help you configure your MCP servers today.")).toBe("");
    expect(guardGeneratedTitle("What would you like to build?")).toBe("");
    expect(guardGeneratedTitle("Sure! Let us fix that")).toBe("");
    expect(
      guardGeneratedTitle("one two three four five six seven eight nine ten eleven"),
    ).toBe("");
  });

  it("runUtilityTitleAgent uses direct LLMService.complete() with thinking: false and maxTokens <= 64 (no full kernel run)", async () => {
    const { ReactiveAgent } = await import("@reactive-agents/runtime");
    const { spyOn } = await import("bun:test");
    const { buildTitleCompletionRequest } = await import("../services/chat-turn-executor.js");

    const req = buildTitleCompletionRequest("Help me debug MCP", "Let's check your server config.", { numCtx: 8192 });
    expect(req.thinking).toBe(false);
    expect(req.maxTokens).toBeLessThanOrEqual(64);
    expect(req.systemPrompt).toBe(CHAT_TITLE_SYSTEM_PROMPT);

    const runSpy = spyOn(ReactiveAgent.prototype, "run");
    try {
      const runaway = await runUtilityTitleAgent("Help me debug MCP", "", {
        provider: "test",
      });
      expect(runaway).toBe("");
      expect(runSpy).toHaveBeenCalledTimes(0);
    } finally {
      runSpy.mockRestore();
    }
  });
});

describe("B8b: autonomic.create soul persistence and brace-free SKILL.md", () => {
  it("accepts and persists soul (SOUL.md) on autonomic.create and autonomic.update", async () => {
    const { deps, db, close } = makeTestCortexOpDeps();
    try {
      const tool = makeCortexChatTool(deps, { posture: "auto" });

      const soulText = [
        "# Mission",
        "Monitor CI failures and summarize root causes.",
        "# Autonomy Boundaries",
        "Read-only inspection autonomously; ask before opening PRs.",
      ].join("\n");

      const created = (await Effect.runPromise(
        tool.handler({
          op: "autonomic.create",
          input: {
            id: "ci-triage",
            name: "CI Triage",
            soul: soulText,
            toolPosture: "read-only",
            model: "claude-sonnet-4-20250514",
          },
        }),
      )) as { bot: { id: string; soul: string | null; systemPrompt: string | null } };

      expect(created.bot.id).toBe("ci-triage");
      expect(created.bot.soul).toBe(soulText);
      expect(created.bot.systemPrompt).toBe(soulText);

      const listed = await listAutonomics(db, deps.gateway, deps.inboxOpts);
      const found = listed.autonomics.find((b) => b.id === "ci-triage");
      expect(found?.soul).toBe(soulText);
      expect(found?.systemPrompt).toBe(soulText);

      const updated = await updateAutonomic(db, deps.gateway, "ci-triage", { soul: "Updated soul v2" });
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.entry.soul).toBe("Updated soul v2");
        expect(updated.entry.systemPrompt).toBe("Updated soul v2");
      }
    } finally {
      close();
    }
  });

  it("apps/cortex/.agents/skills/cortex/SKILL.md has zero braces and documents soul, offer: true, and kind: schedule", () => {
    const skillPath = join(import.meta.dir, "../../.agents/skills/cortex/SKILL.md");
    const content = readFileSync(skillPath, "utf8");
    expect(content).not.toMatch(/[{}]/);
    expect(content).toContain("soul");
    expect(content).toContain("offer: true");
    expect(content).toContain('kind: "schedule"');
    expect(content).toContain("config.eventName");
  });
});
