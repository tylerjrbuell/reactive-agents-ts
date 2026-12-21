import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import {
  ManagedIntervalScheduler,
  createScopedScheduleRegistry,
} from "../services/cortex-scheduler.js";

const serverServicesDir = resolve(import.meta.dir, "../services");

describe("ManagedIntervalScheduler", () => {
  it("runs ticks repeatedly and stops cleanly with zero trailing ticks", async () => {
    let count = 0;
    const scheduler = new ManagedIntervalScheduler({
      name: "test-tick",
      initialDelayMs: 5,
      intervalMs: 10,
      onTick: () => {
        count += 1;
      },
    });

    scheduler.start();
    // Idempotent second start
    scheduler.start();
    expect(scheduler.isRunning).toBe(true);

    await new Promise((r) => setTimeout(r, 45));
    await scheduler.dispose();
    const stoppedAt = count;
    expect(scheduler.isRunning).toBe(false);
    expect(stoppedAt).toBeGreaterThanOrEqual(1);

    await new Promise((r) => setTimeout(r, 35));
    expect(count).toBe(stoppedAt);
  });

  it("contains tick errors and invokes onError without halting the loop", async () => {
    const errors: unknown[] = [];
    let ticks = 0;
    const scheduler = new ManagedIntervalScheduler({
      name: "test-error",
      initialDelayMs: 5,
      intervalMs: 10,
      onTick: () => {
        ticks += 1;
        if (ticks === 1) throw new Error("transient boom");
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    scheduler.start();
    await new Promise((r) => setTimeout(r, 45));
    await scheduler.dispose();

    expect(errors.length).toBe(1);
    expect(ticks).toBeGreaterThanOrEqual(2);
  });

  it("skips overlapping ticks when preventOverlap is true", async () => {
    let active = 0;
    let maxActive = 0;
    let completed = 0;

    const scheduler = new ManagedIntervalScheduler({
      name: "test-overlap",
      initialDelayMs: 5,
      intervalMs: 5,
      preventOverlap: true,
      onTick: async () => {
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        completed += 1;
      },
    });

    scheduler.start();
    await new Promise((r) => setTimeout(r, 60));
    await scheduler.dispose();

    expect(maxActive).toBe(1);
    expect(completed).toBeGreaterThanOrEqual(1);
  });

  it("cancels pending initial delay when stop() is called synchronously", async () => {
    let fired = false;
    const scheduler = new ManagedIntervalScheduler({
      name: "test-cancel-initial",
      initialDelayMs: 30,
      intervalMs: 30,
      onTick: () => {
        fired = true;
      },
    });

    scheduler.start();
    scheduler.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(fired).toBe(false);
  });
});

describe("createScopedScheduleRegistry", () => {
  it("registers cron schedules, collects due fires, and closes cleanly", async () => {
    const scoped = createScopedScheduleRegistry();
    try {
      await Effect.runPromise(
        scoped.registry.create({
          id: "agent-cron-1",
          name: "Every 15m",
          cron: "*/15 * * * *",
          instruction: "run check",
          agentId: "agent-cron-1",
          catchUp: { mode: "skip" },
          source: "config",
        }),
      );

      const list = await Effect.runPromise(scoped.registry.list());
      expect(list.length).toBe(1);
      expect(list[0]?.id).toBe("agent-cron-1");

      const due = await Effect.runPromise(
        scoped.registry.collectDue(Date.UTC(2026, 11, 21, 12, 0, 0)),
      );
      expect(Array.isArray(due)).toBe(true);
    } finally {
      await scoped.close();
      // Idempotent second close
      await scoped.close();
    }
  });
});

describe("Cortex scheduler consolidation regression", () => {
  const consolidatedFiles = [
    "chat-schedule-service.ts",
    "gateway-process-manager.ts",
    "voice/speech-supervisor.ts",
  ];

  for (const relPath of consolidatedFiles) {
    it(`${relPath} contains zero raw setInterval calls`, () => {
      const src = readFileSync(resolve(serverServicesDir, relPath), "utf8");
      expect(src).not.toMatch(/\bsetInterval\s*\(/);
    });
  }
});
