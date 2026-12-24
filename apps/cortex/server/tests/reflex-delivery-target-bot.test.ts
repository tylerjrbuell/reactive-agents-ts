/**
 * Pin: a Reflex `delivery` with `targetBotId` appends its summary to the TARGET Autonomic's Home
 * Chat (not the Reflex owner's), including when the Reflex is reached through an `emit` fan-out.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { createGatewayAgent } from "../db/queries.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { createTrigger } from "../services/triggers.js";
import { ReflexSupervisor } from "../services/reflex-supervisor.js";

function addBot(db: Database, id: string): void {
  createGatewayAgent(
    db,
    id,
    id,
    JSON.stringify({
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      autonomic: { manifest: { schemaVersion: "1", id, name: id, autonomy: { defaultAction: "deny" } } },
    }),
    null,
    "gateway",
  );
}

describe("Reflex delivery to a target Autonomic's Home Chat", () => {
  let tmpDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ra-reflex-target-"));
    db = openDatabase(":memory:");
    addBot(db, "source-bot");
    addBot(db, "target-bot");
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeSupervisor = (): ReflexSupervisor =>
    new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (autonomicId, _prompt, meta) => {
        await meta.onRunCompleted?.({
          runId: "run-target-1",
          agentId: autonomicId,
          status: "completed",
          output: "Target bot report",
        });
        return { runId: "run-target-1", agentId: autonomicId };
      },
    });

  const homeOf = (botId: string): string => {
    const home = ensureBotHomeSession(db, botId);
    expect(home.ok).toBe(true);
    return home.ok ? home.homeSessionId : "";
  };

  test("targetBotId routes the summary to the target's Home Chat, not the owner's", async () => {
    const sourceHome = homeOf("source-bot");
    const targetHome = homeOf("target-bot");
    await Effect.runPromise(
      createTrigger(db, {
        id: "t-cross",
        autonomicId: "source-bot",
        name: "Cross Bot",
        kind: "event",
        config: {
          eventName: "cross.go",
          delivery: { target: "home-chat", letAutonomicReact: false, targetBotId: "target-bot" },
        },
        promptTemplate: "Do the thing",
      }),
    );
    const supervisor = makeSupervisor();
    try {
      await supervisor.dispatchEvent("cross.go", {});
      const targetTurns = getChatTurns(db, targetHome);
      expect(targetTurns.some((t) => t.content.includes("Cross Bot"))).toBe(true);
      expect(targetTurns.at(-1)?.runId).toBe("run-target-1");
      expect(getChatTurns(db, sourceHome).some((t) => t.content.includes("Cross Bot"))).toBe(false);
    } finally {
      await supervisor.stop();
    }
  });

  test("a Reflex reached by an emit fan-out still delivers to its target Autonomic's Home Chat", async () => {
    const targetHome = homeOf("target-bot");
    await Effect.runPromise(
      createTrigger(db, {
        id: "t-emitter",
        autonomicId: "source-bot",
        name: "Emitter",
        kind: "event",
        config: { eventName: "emit.start", emit: { eventName: "emit.derived", stopAfterEmit: true } },
        promptTemplate: "unused",
      }),
    );
    await Effect.runPromise(
      createTrigger(db, {
        id: "t-derived",
        autonomicId: "source-bot",
        name: "Derived Reflex",
        kind: "event",
        config: {
          eventName: "emit.derived",
          delivery: { target: "home-chat", letAutonomicReact: false, targetBotId: "target-bot" },
        },
        promptTemplate: "Handle {{event.payload}}",
      }),
    );
    const supervisor = makeSupervisor();
    try {
      await supervisor.dispatchEvent("emit.start", { id: "x1" });
      expect(getChatTurns(db, targetHome).some((t) => t.content.includes("Derived Reflex"))).toBe(true);
    } finally {
      await supervisor.stop();
    }
  });
});
