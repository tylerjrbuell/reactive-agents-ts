/**
 * Pin: a Reflex whose run FAILED (max_iterations) reaches Home Chat as exactly ONE truthful
 * Alert turn (never "completed", no duplicate passive stub), even when the Bot reacts and the
 * wake hits a busy Home Chat.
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
import { listQueuedWakes } from "../db/queued-wake-queries.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { ChatSessionBusyError } from "../services/chat-session-service.js";
import { createTrigger } from "../services/triggers.js";
import { ReflexSupervisor } from "../services/reflex-supervisor.js";

describe("Reflex failure delivery (live trace 01MAYQ1D regression)", () => {
  let tmpDir: string;
  let db: Database;
  let homeId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ra-reflex-fail-"));
    db = openDatabase(":memory:");
    createGatewayAgent(
      db,
      "fail-bot",
      "fail-bot",
      JSON.stringify({
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        autonomic: { manifest: { schemaVersion: "1", id: "fail-bot", name: "fail-bot", autonomy: { defaultAction: "deny" } } },
      }),
      null,
      "gateway",
    );
    const home = ensureBotHomeSession(db, "fail-bot");
    homeId = home.ok ? home.homeSessionId : "";
  });
  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const supervisorWith = (runSessionTurn?: (s: string, m: string) => Promise<unknown>): ReflexSupervisor =>
    new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (autonomicId, _prompt, meta) => {
        await meta.onRunCompleted?.({
          runId: "run-maxiter",
          agentId: autonomicId,
          status: "failed",
          error: "Run ended without finishing: it hit the iteration limit (max_iterations).",
          output: "I got partway",
          terminatedBy: "max_iterations",
          durationMs: 61_000,
        });
        return { runId: "run-maxiter", agentId: autonomicId };
      },
      ...(runSessionTurn ? { runSessionTurn } : {}),
    });

  const addReflex = (react: boolean) =>
    Effect.runPromise(
      createTrigger(db, {
        id: "t-fail",
        autonomicId: "fail-bot",
        name: "Home Delivery",
        kind: "event",
        config: { eventName: "fail.go", delivery: { target: "home-chat", letAutonomicReact: react } },
        promptTemplate: "Deliver the thing",
      }),
    );

  test("passive: one Alert turn with the exact reason, partial output and runs.get hint", async () => {
    await addReflex(false);
    const supervisor = supervisorWith();
    try {
      await supervisor.dispatchEvent("fail.go", {});
      const turns = getChatTurns(db, homeId);
      expect(turns).toHaveLength(1);
      const text = turns[0]!.content;
      expect(text.startsWith("Alert:")).toBe(true);
      expect(text).toContain("FAILED [max_iterations]");
      expect(text).toContain("iteration limit");
      expect(text).toContain("I got partway");
      expect(text).toContain("run-maxiter");
      expect(text).toContain("runs.get");
      expect(text).not.toContain("completed");
    } finally {
      await supervisor.stop();
    }
  });

  test("react + busy Home Chat: still exactly one report turn and one durable wake", async () => {
    await addReflex(true);
    const supervisor = supervisorWith(async () => {
      throw new ChatSessionBusyError(homeId);
    });
    try {
      await supervisor.dispatchEvent("fail.go", {});
      expect(getChatTurns(db, homeId)).toHaveLength(1);
      expect(listQueuedWakes(db, "fail-bot", "reflex")).toHaveLength(1);
    } finally {
      await supervisor.stop();
    }
  });

  test("source: no passive-stub path remains in reflex-delivery", async () => {
    const src = await Bun.file(new URL("../services/reflex-delivery.ts", import.meta.url)).text();
    expect(src.includes("deliverPassively")).toBe(false);
  });
});
