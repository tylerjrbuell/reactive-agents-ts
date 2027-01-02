// Run: bun run repo test apps/cortex/server/tests/cortex-chat-tool.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { resolveToolEffect, toolEffect } from "@reactive-agents/tools";
import {
  CORTEX_READ_ONLY_SYSTEM_LINE,
  CORTEX_SKILL_NAME,
  CORTEX_SYSTEM_LINE,
  CORTEX_TOOL_NAME,
  closestOpIds,
  isReadOnlyAllowedOp,
  levenshteinDistance,
  makeCortexChatTool,
} from "../ops/cortex-chat-tool.js";
import { CORTEX_OPS } from "../ops/registry.js";
import {
  CORTEX_SKILL_CATALOG_MAX_TOKENS,
  CortexTurnPinState,
  composeChatControlExtensions,
  cortexSkillFile,
  loadCortexSkillCatalog,
  resolveChatCortexSkills,
} from "../services/cortex-chat-extensions.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { spawnBotWorker } from "../services/bot-workers.js";
import { buildGatewayFleetTool } from "../services/gateway-fleet-tool.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  installResourceEventEmitter(null);
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture(overrides?: Parameters<typeof makeTestCortexOpDeps>[0]) {
  const f = makeTestCortexOpDeps(overrides);
  cleanups.push(f.close);
  return f;
}

describe("Wave 2.4 — single registry-projected cortex tool", () => {
  it("projects all 64 CortexOps with exact per-call effectOf classification", () => {
    expect(CORTEX_OPS.length).toBe(64);
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });

    expect(tool.definition.name).toBe(CORTEX_TOOL_NAME);
    expect(toolEffect(tool.definition)).toBe("write");
    const opParam = tool.definition.parameters.find((p) => p.name === "op");
    expect(opParam?.enum?.length).toBe(64);

    for (const op of CORTEX_OPS) {
      expect(opParam?.enum).toContain(op.id);
      expect(resolveToolEffect(tool.definition, { op: op.id })).toBe(op.effect);
    }
    expect(resolveToolEffect(tool.definition, { op: "nonexistent.op" })).toBe("unknown");
    expect(resolveToolEffect(tool.definition, {})).toBe("unknown");
  });

  it("Offer-Truthfulness Invariant: read-only posture advertises read ops + allowInReadOnly peer messaging and fails closed on state-mutating writes", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "read-only" });
    const allowedInReadOnly = CORTEX_OPS.filter(isReadOnlyAllowedOp);
    const deniedInReadOnly = CORTEX_OPS.filter((o) => !isReadOnlyAllowedOp(o));

    expect(toolEffect(tool.definition)).toBe("read");
    const opParam = tool.definition.parameters.find((p) => p.name === "op");
    expect(opParam?.enum).toEqual(allowedInReadOnly.map((o) => o.id));
    expect(opParam?.enum).toContain("peer.send");
    expect(opParam?.enum).toContain("peer.reply");
    expect(resolveToolEffect(tool.definition, { op: "peer.send" })).toBe("read");
    expect(resolveToolEffect(tool.definition, { op: "peer.reply" })).toBe("read");
    expect(resolveToolEffect(tool.definition, { op: "team.delegate" })).toBe("write");
    expect(resolveToolEffect(tool.definition, { op: "autonomic.create" })).toBe("write");
    expect(resolveToolEffect(tool.definition, { op: "autonomic.delete" })).toBe("destructive");

    for (const denied of deniedInReadOnly) {
      expect(opParam?.enum).not.toContain(denied.id);
      expect(tool.definition.description).not.toContain(denied.id);
    }

    const writeErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "autonomic.create", input: { id: "x", name: "X" } })),
    );
    expect(writeErr._tag).toBe("ToolExecutionError");
    expect(writeErr.message).toContain("read-only");

    const delegateErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "team.delegate", input: { botId: "x", task: "do work" } })),
    );
    expect(delegateErr._tag).toBe("ToolExecutionError");
    expect(delegateErr.message).toContain("read-only");

    const destErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "autonomic.delete", input: { id: "x" } })),
    );
    expect(destErr._tag).toBe("ToolExecutionError");
    expect(destErr.message).toContain("read-only");
  });

  it("allows peer.send execution under read-only posture without widening other write ops", async () => {
    const { deps } = fixture();
    const autoTool = makeCortexChatTool(deps, { posture: "auto" });
    await Effect.runPromise(
      autoTool.handler({
        op: "autonomic.create",
        input: { id: "ro-sender", name: "RO Sender", prompt: "Observe", provider: "test" },
      }),
    );
    await Effect.runPromise(
      autoTool.handler({
        op: "autonomic.create",
        input: { id: "ro-target", name: "RO Target", prompt: "Handle", provider: "test" },
      }),
    );

    const roTool = makeCortexChatTool(deps, { posture: "read-only" });
    const sent = (await Effect.runPromise(
      roTool.handler({
        op: "peer.send",
        input: {
          fromBotId: "ro-sender",
          toBotId: "ro-target",
          kind: "status",
          message: "Read-only observer reporting health status.",
          awaitReply: false,
        },
      }),
    )) as { applied: boolean; messageId: string; delivery: string };
    expect(sent.applied).toBe(true);
    expect(typeof sent.messageId).toBe("string");
    expect(sent.delivery).toBe("appended");
  });

  describe("peer ops sender identity", () => {
    async function twoBots() {
      const f = fixture();
      const tool = makeCortexChatTool(f.deps, { posture: "auto" });
      for (const id of ["alpha", "beta"]) {
        await Effect.runPromise(
          tool.handler({ op: "autonomic.create", input: { id, name: id, prompt: "Work", provider: "test" } }),
        );
      }
      return f;
    }
    const status = { toBotId: "beta", kind: "status", message: "Done." };
    const send = (tool: ReturnType<typeof makeCortexChatTool>, input: Record<string, unknown>) =>
      tool.handler({ op: "peer.send", input });

    it("defaults fromBotId to the calling Bot when omitted or blank, for send and reply", async () => {
      const { deps } = await twoBots();
      const asAlpha = makeCortexChatTool({ ...deps, callerBotId: "alpha" }, { posture: "auto" });
      for (const input of [status, { ...status, fromBotId: "  " }]) {
        const sent = (await Effect.runPromise(send(asAlpha, input))) as { fromBotId: string };
        expect(sent.fromBotId).toBe("alpha");
      }
      // Reply gets the same default: it reaches the message lookup instead of failing the decode.
      const err = await Effect.runPromise(
        Effect.flip(asAlpha.handler({ op: "peer.reply", input: { messageId: "peer_none", message: "ok" } })),
      );
      expect(err.message).toContain('Unknown peer message "peer_none"');
      expect(asAlpha.definition.description).toContain("fromBotId");
    });

    it("keeps fromBotId required without a calling Bot, and rejects another Bot's id with one", async () => {
      const { deps } = await twoBots();
      const general = makeCortexChatTool(deps, { posture: "auto" });
      const missing = await Effect.runPromise(Effect.flip(send(general, status)));
      expect(missing.message).toContain('field "fromBotId"');

      const asAlpha = makeCortexChatTool({ ...deps, callerBotId: "alpha" }, { posture: "auto" });
      const spoofed = await Effect.runPromise(
        Effect.flip(send(asAlpha, { ...status, fromBotId: "beta", toBotId: "alpha" })),
      );
      expect(spoofed.message).toContain('cannot act as "beta"');
    });

    it("names every missing field in one single-line error", async () => {
      const { deps } = await twoBots();
      const general = makeCortexChatTool(deps, { posture: "auto" });
      const err = await Effect.runPromise(Effect.flip(send(general, { toBotId: "beta", kind: "status" })));
      expect(err.message).toContain('field "fromBotId"');
      expect(err.message).toContain('field "message"');
      expect(err.message.includes("\n")).toBe(false);
      expect(err.message).not.toContain("{");
    });

    it("takes the calling Bot from the Home Chat binding in chat", async () => {
      const { deps } = await twoBots();
      const home = ensureBotHomeSession(deps.db, "alpha");
      if (!home.ok) throw new Error("no home session");
      const ext = composeChatControlExtensions({
        sessionId: home.homeSessionId,
        agentControl: false,
        posture: "auto",
        sessionControl: undefined,
        cortexOps: deps,
      });
      const cortex = ext.extraTools.find((t) => t.definition.name === CORTEX_TOOL_NAME);
      if (!cortex) throw new Error("no cortex tool");
      const sent = (await Effect.runPromise(send(cortex, status))) as { fromBotId: string };
      expect(sent.fromBotId).toBe("alpha");
      expect(deps.callerBotId).toBeUndefined();
    });

    it("takes the parent Bot from the worker binding in a worker chat, and rejects another sender", async () => {
      const { deps } = await twoBots();
      const spawned = spawnBotWorker(deps.db, "alpha", { name: "Scout" });
      if (!spawned.ok) throw new Error(spawned.error);
      const ext = composeChatControlExtensions({
        sessionId: spawned.worker.sessionId,
        agentControl: false,
        posture: "auto",
        sessionControl: undefined,
        cortexOps: deps,
      });
      const cortex = ext.extraTools.find((t) => t.definition.name === CORTEX_TOOL_NAME);
      if (!cortex) throw new Error("no cortex tool");

      const sent = (await Effect.runPromise(send(cortex, status))) as { fromBotId: string };
      expect(sent.fromBotId).toBe("alpha");
      const spoofedSend = await Effect.runPromise(
        Effect.flip(send(cortex, { ...status, fromBotId: "beta", toBotId: "alpha" })),
      );
      expect(spoofedSend.message).toContain('cannot act as "beta"');
      const spoofedReply = await Effect.runPromise(
        Effect.flip(cortex.handler({ op: "peer.reply", input: { messageId: "peer_none", fromBotId: "beta", message: "x" } })),
      );
      expect(spoofedReply.message).toContain('cannot act as "beta"');
    });

    it("takes the calling Bot from the gateway in an autonomous run", async () => {
      const { deps } = await twoBots();
      const fleet = buildGatewayFleetTool(deps, "alpha", { role: "orchestrator" }, "auto");
      if (!fleet) throw new Error("no fleet tool");
      const sent = (await Effect.runPromise(send(fleet.tool, status))) as { fromBotId: string };
      expect(sent.fromBotId).toBe("alpha");
    });
  });

  it("Item 267 healing: unknown op fails with ToolExecutionError and top-3 Levenshtein suggestions", async () => {
    expect(levenshteinDistance("autonomic.lst", "autonomic.list")).toBe(1);
    expect(closestOpIds("autonomic.lst", CORTEX_OPS.map((o) => o.id), 3)[0]).toBe("autonomic.list");

    const { deps } = fixture();
    const autoTool = makeCortexChatTool(deps, { posture: "auto" });
    const err = await Effect.runPromise(Effect.flip(autoTool.handler({ op: "autonomic.lst" })));
    expect(err._tag).toBe("ToolExecutionError");
    expect(err.message).toContain('Unknown cortex op "autonomic.lst"');
    expect(err.message).toContain("autonomic.list");

    // In read-only posture, suggestions never include write/destructive ops.
    const roTool = makeCortexChatTool(deps, { posture: "read-only" });
    const roErr = await Effect.runPromise(Effect.flip(roTool.handler({ op: "autonomic.delet" })));
    expect(roErr._tag).toBe("ToolExecutionError");
    expect(roErr.message).not.toContain("autonomic.delete");
    expect(roErr.message).toContain("autonomic.get");
  });

  it("Item 267 healing: schema validation failure fails with 1-line brace-free field error", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });
    const err = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "autonomic.create", input: { id: "missing-name" } })),
    );
    expect(err._tag).toBe("ToolExecutionError");
    expect(err.message).toContain("autonomic.create");
    expect(err.message).toContain("name");
    expect(err.message).not.toContain("{");
    expect(err.message).not.toContain("}");
    expect(err.message.includes("\n")).toBe(false);
  });

  it("Item 267 healing: not-found resource errors fail cleanly with corresponding *.list hint", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });

    for (const [op, input, expectedHint] of [
      ["autonomic.get", { botId: "does-not-exist" }, "autonomic.list"],
      ["runs.get", { runId: "missing-run" }, "runs.list"],
      ["reflex.get", { triggerId: "missing-trigger" }, "reflex.list"],
      ["inbox.get", { workItemId: "missing-item" }, "inbox.list"],
      ["lab.delete", { agentId: "missing-agent" }, "lab.list"],
    ] as const) {
      const err = await Effect.runPromise(Effect.flip(tool.handler({ op, input })));
      expect(err._tag).toBe("ToolExecutionError");
      expect(err.message).toContain(expectedHint);
    }
  });

  it("an unknown parentBotId on any worker.* op hints autonomic.list, never worker.list", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });

    const spawnErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "worker.spawn", input: { parentBotId: "default", name: "Scout" } })),
    );
    expect(spawnErr.message).toBe(
      'Autonomic "default" not found. Call autonomic.list to list valid Autonomic IDs.',
    );
    expect(spawnErr.message.split("autonomic.list").length - 1).toBe(1);

    for (const [op, input] of [
      ["worker.list", { parentBotId: "default" }],
      ["worker.message", { parentBotId: "default", workerId: "w", message: "go" }],
      ["worker.stop", { parentBotId: "default", workerId: "w" }],
      ["worker.clear", { parentBotId: "default" }],
    ] as const) {
      const err = await Effect.runPromise(Effect.flip(tool.handler({ op, input })));
      expect(err.message).toBe(
        'Autonomic "default" not found. Call cortex with op "autonomic.list" to list valid Autonomic IDs (or use spawn-agents / spawn-agent for Chat sub-agents).',
      );
    }
  });

  it("an unknown workerId under a valid parent hints worker.list", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });
    await Effect.runPromise(
      tool.handler({ op: "autonomic.create", input: { id: "lead", name: "Lead", prompt: "Work", provider: "test" } }),
    );

    for (const [op, input] of [
      ["worker.message", { parentBotId: "lead", workerId: "ghost", message: "go" }],
      ["worker.stop", { parentBotId: "lead", workerId: "ghost" }],
    ] as const) {
      const err = await Effect.runPromise(Effect.flip(tool.handler({ op, input })));
      expect(err.message).toBe('Worker "ghost" not found under bot "lead". Call cortex with op "worker.list" to list valid IDs.');
    }
  });

  it("executes real CRUD ops end-to-end and preserves onMutated + cortex.resource.changed broadcasts", async () => {
    const hookEvents: Array<{ resource: CortexResourceName; action: string | undefined; id: string | undefined }> = [];
    const busEvents: Array<{ resource: CortexResourceName; action: string | undefined; id: string | undefined }> = [];
    installResourceEventEmitter((resource, action, id) => {
      busEvents.push({ resource, action, id });
    });

    const { deps } = fixture({
      onMutated: (resource, action, id) => {
        hookEvents.push({ resource, action, id });
      },
    });
    const tool = makeCortexChatTool(deps, { posture: "auto" });

    const created = (await Effect.runPromise(
      tool.handler({
        op: "autonomic.create",
        input: { id: "daily-brief", name: "Daily Brief", prompt: "Summarize updates", provider: "test" },
      }),
    )) as { applied: boolean; status: string; bot: { id: string; name: string } };
    expect(created.applied).toBe(true);
    expect(created.status).toBe("applied");
    expect(created.bot.id).toBe("daily-brief");
    expect(hookEvents.some((e) => e.resource === "autonomics" && e.id === "daily-brief")).toBe(true);
    expect(busEvents.some((e) => e.resource === "autonomics" && e.id === "daily-brief")).toBe(true);

    const listed = (await Effect.runPromise(tool.handler({ op: "autonomic.list" }))) as {
      applied?: boolean;
      bots: Array<{ id: string }>;
    };
    expect(listed.applied).toBeUndefined();
    expect(listed.bots.some((a) => a.id === "daily-brief")).toBe(true);

    const status = (await Effect.runPromise(tool.handler({ op: "status.get" }))) as {
      ok?: boolean;
      counts?: { agents?: number };
    };
    expect(status.ok).toBe(true);
    expect(status.counts?.agents ?? 0).toBeGreaterThanOrEqual(1);

    const deleted = (await Effect.runPromise(
      tool.handler({ op: "autonomic.delete", input: { botId: "daily-brief" } }),
    )) as { applied: boolean; status: string; deleted: boolean; botId: string };
    expect(deleted.applied).toBe(true);
    expect(deleted.status).toBe("applied");
    expect(deleted.deleted).toBe(true);
    expect(deleted.botId).toBe("daily-brief");
  });

  it("executes read-only ops cleanly across every noun without error", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "read-only" });

    for (const op of [
      "status.get",
      "autonomic.list",
      "reflex.list",
      "runs.list",
      "inbox.list",
      "team.list",
      "mcp.list",
      "skills.list",
      "lab.list",
      "eval.list",
      "settings.get",
    ] as const) {
      const res = await Effect.runPromise(tool.handler({ op }));
      expect(res).toBeDefined();
    }
  });
});

describe("Wave 2.4 — brace-free cortex SKILL.md & truthful read-only gating", () => {
  it("apps/cortex/.agents/skills/cortex/SKILL.md contains ZERO curly braces and stays within catalog token budget", () => {
    const raw = readFileSync(cortexSkillFile(), "utf8");
    expect(raw).not.toContain("{");
    expect(raw).not.toContain("}");

    const catalog = loadCortexSkillCatalog();
    expect(catalog).not.toBeNull();
    expect(catalog!.name).toBe(CORTEX_SKILL_NAME);
    expect(catalog!.catalogTokens).toBeLessThanOrEqual(CORTEX_SKILL_CATALOG_MAX_TOKENS);

    // Fits comfortably under the 32K local-model skill activation cap (3,276 tokens at 10% of 32,768).
    const strippedBody = raw.replace(/^---[\s\S]*?---\s*/, "");
    const wrappedLen = strippedBody.length + 80; // matches buildSkillContentXml wrapper overhead
    const bodyTokens = Math.ceil(wrappedLen / 4);
    expect(bodyTokens).toBeLessThanOrEqual(3000);
    expect(bodyTokens).toBeLessThanOrEqual(2850);

    // Every registered op ID is documented in the single SKILL.md.
    for (const op of CORTEX_OPS) {
      expect(raw).toContain(op.id);
    }

    // System prompt lines and tool descriptions are also brace-free and warn against false claims on offers.
    expect(CORTEX_SYSTEM_LINE).not.toContain("{");
    expect(CORTEX_SYSTEM_LINE).not.toContain("}");
    expect(CORTEX_SYSTEM_LINE).toContain("pending_user_confirmation");
    expect(CORTEX_READ_ONLY_SYSTEM_LINE).not.toContain("{");
    expect(CORTEX_READ_ONLY_SYSTEM_LINE).not.toContain("}");

    const { deps } = fixture();
    const autoDesc = makeCortexChatTool(deps, { posture: "auto" }).definition.description;
    const roDesc = makeCortexChatTool(deps, { posture: "read-only" }).definition.description;
    expect(autoDesc).not.toContain("{");
    expect(autoDesc).not.toContain("}");
    expect(roDesc).not.toContain("{");
    expect(roDesc).not.toContain("}");
  });

  it("withholds cortex skill and strips cortex pins under read-only posture", () => {
    const stripped = resolveChatCortexSkills(
      { paths: [], activate: ["cortex", "user-skill"] },
      { cortexToolAttached: true, posture: "read-only" },
    );
    expect(stripped.activate).toEqual(["user-skill"]);
    expect(stripped.paths).toEqual([]);

    const autoSkills = resolveChatCortexSkills(
      { paths: [] },
      { cortexToolAttached: true, posture: "auto" },
    );
    expect(autoSkills.paths.length).toBe(1);
  });

  it("composeChatControlExtensions omits cortex on plain auto/answer-for-me/explicit and attaches it for read-only, agentControl, Bot Home, /skill cortex, and explicit tools", async () => {
    const { deps } = fixture();

    // Plain auto & answer-for-me chats omit cortex so Turn 0 stays lean and keeps spawn-agents unobstructed.
    for (const posture of ["auto", "answer-for-me", "explicit"] as const) {
      const ext = composeChatControlExtensions({
        sessionId: `s-${posture}`,
        agentControl: false,
        posture,
        sessionControl: undefined,
        cortexOps: deps,
      });
      expect(ext.cortexToolAttached).toBe(false);
      expect(ext.extraTools).toEqual([]);
    }

    // Read-only keeps the read-only cortex tool (without cortex SKILL.md).
    const roExt = composeChatControlExtensions({
      sessionId: "s-ro",
      agentControl: false,
      posture: "read-only",
      sessionControl: undefined,
      cortexOps: deps,
    });
    expect(roExt.cortexToolAttached).toBe(true);
    expect(roExt.extraTools.map((t) => t.definition.name)).toEqual([CORTEX_TOOL_NAME]);

    // Forge / agent-control attaches cortex even in auto.
    const forgeExt = composeChatControlExtensions({
      sessionId: "s-forge",
      agentControl: true,
      posture: "auto",
      sessionControl: undefined,
      cortexOps: deps,
    });
    expect(forgeExt.cortexToolAttached).toBe(true);
    expect(forgeExt.extraTools.map((t) => t.definition.name)).toEqual([CORTEX_TOOL_NAME]);

    // Explicit /skill cortex pin attaches cortex in auto.
    const pinState = new CortexTurnPinState();
    await pinState.prepare("s-pin", { toolPosture: "auto" }, {
      pins: [CORTEX_SKILL_NAME],
      attached: true,
      evict: async () => {},
    });
    const pinnedExt = composeChatControlExtensions({
      sessionId: "s-pin",
      agentControl: false,
      posture: "auto",
      pinState,
      sessionControl: undefined,
      cortexOps: deps,
    });
    expect(pinnedExt.cortexToolAttached).toBe(true);
    expect(pinnedExt.extraTools.map((t) => t.definition.name)).toEqual([CORTEX_TOOL_NAME]);

    // Explicit tools entry naming cortex attaches it in auto.
    const toolsExt = composeChatControlExtensions({
      sessionId: "s-tools",
      agentControl: false,
      posture: "auto",
      sessionControl: undefined,
      cortexOps: deps,
      lazyMcp: {
        db: deps.db,
        state: new McpLazyTurnState(),
        agentConfig: { toolPosture: "auto", tools: [CORTEX_TOOL_NAME] },
      },
    });
    expect(toolsExt.cortexToolAttached).toBe(true);
    expect(toolsExt.extraTools.some((t) => t.definition.name === CORTEX_TOOL_NAME)).toBe(true);
  });
});
