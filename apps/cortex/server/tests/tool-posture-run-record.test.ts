/**
 * Cortex -> runtime boundary: the tool posture Cortex resolves reaches the framework as the run
 * option `toolPosture`, so `run-started.config.builder.toolPosture` records it. The harness reads it
 * only from that option (the task carrier), so a Cortex path that does not forward it records nothing.
 *
 * Each case drives the real Cortex path (desk runner, chat turn and stream, gateway fire) with the
 * scripted `test` provider and real ingest, then reads the stored `AgentStarted` event, whose
 * `config` is the run's `run-started.config`. No model calls.
 *
 * RED-ON-CUT: drop `...toolPostureRunOption(...)` at its call site in `runner-service.ts` (desk
 * run), `chat-turn-executor.ts` (chat turn / stream) or `gateway-process-manager.ts` (gateway
 * fire) and the matching case below fails.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { APPROVAL_POSTURES } from "@reactive-agents/tools";
import type { ToolPosture as RuntimeToolPosture } from "@reactive-agents/runtime";
import { applySchema, openDatabase } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexEventBridge, CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive } from "../services/runner-service.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { GatewayProcessManager } from "../services/gateway-process-manager.js";
import { parseToolPosture, toolPostureRunOption, type ToolPosture } from "../services/tool-posture.js";

const POSTURES: readonly ToolPosture[] = ["read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit"];

describe("Cortex ToolPosture is the framework ToolPosture", () => {
  it("has exactly the canonical approval postures plus explicit", () => {
    const framework: readonly string[] = [...APPROVAL_POSTURES, "explicit"];
    const ours: string[] = [...POSTURES];
    expect(ours.sort()).toEqual([...framework].sort());
  });

  it("is assignable to the runtime option type (compile-time pin)", () => {
    const forwarded: RuntimeToolPosture | undefined = toolPostureRunOption("auto").toolPosture;
    expect(forwarded).toBe("auto");
  });
});

describe("toolPostureRunOption", () => {
  it.each(POSTURES)("forwards %s", (p) => {
    expect(toolPostureRunOption(p)).toEqual({ toolPosture: p });
  });

  it("yields no key for unset or invalid values", () => {
    expect(toolPostureRunOption(undefined)).toEqual({});
    expect(toolPostureRunOption("yolo")).toEqual({});
    expect(toolPostureRunOption(3)).toEqual({});
    expect(parseToolPosture("yolo")).toBeUndefined();
  });
});

/** `run-started.config.builder` of each stored `AgentStarted` event (oldest first). */
function startedBuilders(db: Database): Record<string, unknown>[] {
  const rows = db.prepare("SELECT payload FROM cortex_events WHERE type = 'AgentStarted' ORDER BY id").all() as { payload: string }[];
  return rows.map((r) => {
    const ev = JSON.parse(r.payload) as { config?: { builder?: Record<string, unknown> } };
    return ev.config?.builder ?? {};
  });
}

/** Poll until `db` holds an `AgentStarted` event (ingest runs forked) or the deadline passes. */
async function untilStarted(db: Database, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (startedBuilders(db).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
}

/** What a run recorded: the posture, or `"absent"` when the run started without one. */
const recorded = (builder: Record<string, unknown> | undefined): unknown =>
  builder === undefined ? "no-run" : "toolPosture" in builder ? builder["toolPosture"] : "absent";

const ingestLayerOf = (db: Database): Layer.Layer<CortexIngestService> =>
  CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive)) as Layer.Layer<CortexIngestService>;

describe("desk run (CortexRunnerService.start)", () => {
  const runOnce = async (toolPosture: unknown): Promise<unknown> => {
    const db = new Database(":memory:");
    applySchema(db);
    const layer = makeCortexRunnerServiceLive({}).pipe(
      Layer.provide(Layer.merge(CortexStoreServiceLive(db), ingestLayerOf(db))),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexRunnerService;
        yield* svc.start({
          provider: "test",
          prompt: "hi",
          testScenario: [{ text: "FINAL ANSWER: done" }],
          ...(toolPosture !== undefined ? { toolPosture: toolPosture as ToolPosture } : {}),
        });
      }).pipe(Effect.provide(layer)),
    );
    await untilStarted(db);
    return recorded(startedBuilders(db)[0]);
  };

  it.each(POSTURES)("records %s", async (posture) => {
    expect(await runOnce(posture)).toBe(posture);
  });

  it("records nothing when no posture was chosen", async () => {
    expect(await runOnce(undefined)).toBe("absent");
  });

  it("records nothing for an invalid posture", async () => {
    expect(await runOnce("yolo")).toBe("absent");
  });
});

describe("chat turn (ChatSessionService)", () => {
  const chatConfig = (toolPosture: string | undefined) => ({
    provider: "test",
    model: "test-model",
    enableTools: true,
    // `explicit` surfaces only the tools picked (none picked = a direct reply with no run);
    // the other postures build their own surface.
    tools: ["file-read"],
    testScenario: [{ text: "FINAL ANSWER: done" }],
    ...(toolPosture !== undefined ? { toolPosture } : {}),
  });

  const turn = async (toolPosture: string | undefined, mode: "chat" | "stream"): Promise<unknown> => {
    const path = tmpDbPath("posture-chat");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db, { ingestLayer: ingestLayerOf(db) });
    try {
      const id = await svc.createSession({ agentConfig: chatConfig(toolPosture) });
      if (mode === "chat") await svc.chat(id, "hi");
      else for await (const _event of svc.chatStream(id, "hi")) void _event;
      await untilStarted(db);
      return recorded(startedBuilders(db)[0]);
    } finally {
      await svc.disposeAll();
      db.close();
      rmDbFiles(path);
    }
  };

  it.each(POSTURES)("chat records %s", async (posture) => {
    expect(await turn(posture, "chat")).toBe(posture);
  });

  it.each(POSTURES)("stream records %s", async (posture) => {
    expect(await turn(posture, "stream")).toBe(posture);
  });

  it("a session created with no posture records the default it resolves to", async () => {
    // Picked tools are a legacy explicit selection; none picked takes the `auto` default.
    expect(await turn(undefined, "chat")).toBe("explicit");
    const path = tmpDbPath("posture-chat-default");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db, { ingestLayer: ingestLayerOf(db) });
    try {
      const { tools: _picked, ...noTools } = chatConfig(undefined);
      const id = await svc.createSession({ agentConfig: noTools });
      await svc.chat(id, "hi");
      await untilStarted(db);
      expect(recorded(startedBuilders(db)[0])).toBe("auto");
    } finally {
      await svc.disposeAll();
      db.close();
      rmDbFiles(path);
    }
  });
});

describe("gateway fire (GatewayProcessManager.triggerNow)", () => {
  const fire = async (toolPosture: string | undefined): Promise<unknown> => {
    const db = new Database(":memory:");
    applySchema(db);
    const bridge = Effect.runSync(CortexEventBridge.pipe(Effect.provide(CortexEventBridgeLive)));
    const ingest = CortexIngestServiceLive(db).pipe(Layer.provide(Layer.succeed(CortexEventBridge, bridge))) as Layer.Layer<CortexIngestService>;
    const gpm = new GatewayProcessManager(db, ingest);
    try {
      createGatewayAgent(
        db,
        "gw-posture",
        "Posture Gateway Agent",
        JSON.stringify({
          prompt: "hi",
          provider: "test",
          model: "test-model",
          strategy: "reactive",
          maxIterations: 3,
          ...(toolPosture !== undefined ? { toolPosture } : {}),
        }),
        null,
      );
      const result = await gpm.triggerNow("gw-posture");
      expect("error" in result).toBe(false);
      await untilStarted(db);
      return recorded(startedBuilders(db)[0]);
    } finally {
      gpm.destroy();
    }
  };

  it.each(POSTURES)("records %s", async (posture) => {
    expect(await fire(posture)).toBe(posture);
  });

  it("a gateway agent with no posture records the one it resolves to (explicit)", async () => {
    expect(await fire(undefined)).toBe("explicit");
  });
});
