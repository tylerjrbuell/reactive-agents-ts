import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Scope } from "effect";
import { Elysia } from "elysia";
import { makeBackgroundProcessService } from "@reactive-agents/tools";
import type {
  BackgroundProcessCompletedEvent,
  BackgroundProcessStartedEvent,
} from "@reactive-agents/core";
import { openDatabase } from "../db/schema.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import {
  BackgroundProcessRegistry,
  deriveProcessLabel,
  installBackgroundProcessRegistry,
} from "../services/background-process-registry.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";
import { processesRouter } from "../api/processes.js";
import { Layer } from "effect";

describe("BackgroundProcessRegistry & /api/processes", () => {
  const emitted: Array<{
    resource: CortexResourceName;
    action?: string | undefined;
    id?: string | undefined;
  }> = [];

  afterEach(() => {
    emitted.length = 0;
    installResourceEventEmitter(null);
    installBackgroundProcessRegistry(null);
  });

  test("deriveProcessLabel uses explicit label or truncates long commands", () => {
    expect(deriveProcessLabel("bun run dev", "Vite server")).toBe("Vite server");
    expect(deriveProcessLabel("echo   hello   world")).toBe("echo hello world");
    expect(deriveProcessLabel("a".repeat(80)).length).toBeLessThanOrEqual(48);
    expect(deriveProcessLabel("a".repeat(80)).endsWith("…")).toBe(true);
  });

  test("ingesting BackgroundProcessStarted & BackgroundProcessCompleted projects state and emits WS invalidation", async () => {
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const db = openDatabase(":memory:");
    const registry = new BackgroundProcessRegistry();
    installBackgroundProcessRegistry(registry);

    const ingestLayer = CortexIngestServiceLive(db).pipe(
      Layer.provide(CortexEventBridgeLive),
    );

    const started: BackgroundProcessStartedEvent = {
      _tag: "BackgroundProcessStarted",
      processId: "proc-ingest-1",
      taskId: "task-1",
      command: "bun run dev --port 5173",
      label: "Dev server",
      isDaemon: true,
      timestamp: 1_000,
    };

    await Effect.runPromise(
      CortexIngestService.pipe(
        Effect.flatMap((svc) =>
          svc.handleEvent("bot-alpha", "run-1", {
            v: 1,
            agentId: "bot-alpha",
            runId: "run-1",
            sessionId: "sess-1",
            event: started,
          }),
        ),
        Effect.provide(ingestLayer),
      ),
    );

    const app = new Elysia().use(processesRouter(registry));

    const listRes1 = await app.handle(new Request("http://localhost/api/processes"));
    expect(listRes1.status).toBe(200);
    const list1 = (await listRes1.json()) as {
      processes: Array<{
        id: string;
        label: string;
        status: string;
        sessionId?: string;
        botId?: string;
        runId?: string;
        canStop: boolean;
      }>;
      runningCount: number;
    };
    expect(list1.runningCount).toBe(1);
    expect(list1.processes[0]?.id).toBe("proc-ingest-1");
    expect(list1.processes[0]?.label).toBe("Dev server");
    expect(list1.processes[0]?.status).toBe("running");
    expect(list1.processes[0]?.sessionId).toBe("sess-1");
    expect(list1.processes[0]?.botId).toBe("bot-alpha");
    expect(list1.processes[0]?.runId).toBe("run-1");
    expect(list1.processes[0]?.canStop).toBe(true);
    expect(emitted.some((e) => e.resource === "processes" && e.action === "started" && e.id === "proc-ingest-1")).toBe(true);

    const completed: BackgroundProcessCompletedEvent = {
      _tag: "BackgroundProcessCompleted",
      processId: "proc-ingest-1",
      taskId: "task-1",
      command: "bun run dev --port 5173",
      status: "completed",
      exitCode: 0,
      tail: "ready in 120ms\nlistening on :5173\n",
      durationMs: 4_500,
      timestamp: 5_500,
    };

    await Effect.runPromise(
      CortexIngestService.pipe(
        Effect.flatMap((svc) =>
          svc.handleEvent("bot-alpha", "run-1", {
            v: 1,
            agentId: "bot-alpha",
            runId: "run-1",
            sessionId: "sess-1",
            event: completed,
          }),
        ),
        Effect.provide(ingestLayer),
      ),
    );

    const listRes2 = await app.handle(new Request("http://localhost/api/processes"));
    const list2 = (await listRes2.json()) as {
      processes: Array<{ id: string; status: string; exitCode?: number; durationMs: number; lastLine: string }>;
      runningCount: number;
    };
    expect(list2.runningCount).toBe(0);
    expect(list2.processes[0]?.status).toBe("completed");
    expect(list2.processes[0]?.exitCode).toBe(0);
    expect(list2.processes[0]?.durationMs).toBe(4_500);
    expect(list2.processes[0]?.lastLine).toBe("listening on :5173");
    expect(emitted.some((e) => e.resource === "processes" && e.action === "completed" && e.id === "proc-ingest-1")).toBe(true);

    const outRes = await app.handle(
      new Request("http://localhost/api/processes/proc-ingest-1/output?tailLines=1"),
    );
    expect(outRes.status).toBe(200);
    const out = (await outRes.json()) as {
      processId: string;
      status: string;
      lines: string[];
      tail: string;
      truncated: boolean;
    };
    expect(out.processId).toBe("proc-ingest-1");
    expect(out.lines).toEqual(["listening on :5173"]);
    expect(out.truncated).toBe(true);

    db.close();
  });

  test("POST /api/processes/:id/stop stops a live BackgroundProcessService process and emits WS invalidation", async () => {
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const scope = await Effect.runPromise(Scope.make());
    try {
      const bgService = await Effect.runPromise(
        makeBackgroundProcessService().pipe(Scope.extend(scope)),
      );
      const registry = new BackgroundProcessRegistry(bgService);
      const app = new Elysia().use(processesRouter(registry));

      const started = await Effect.runPromise(
        bgService.start({
          command: "echo boot-line && sleep 30",
          label: "Sleep worker",
          taskId: "task-live-1",
        }),
      );

      // Give stdout a brief moment to flush the echo line.
      await new Promise((r) => setTimeout(r, 80));

      const listRes = await app.handle(new Request("http://localhost/api/processes?status=running"));
      const list = (await listRes.json()) as {
        processes: Array<{ id: string; label: string; status: string }>;
        runningCount: number;
      };
      expect(list.runningCount).toBe(1);
      expect(list.processes[0]?.id).toBe(started.processId);
      expect(list.processes[0]?.label).toBe("Sleep worker");

      const outRes = await app.handle(
        new Request(`http://localhost/api/processes/${started.processId}/output`),
      );
      expect(outRes.status).toBe(200);
      const out = (await outRes.json()) as { tail: string; status: string };
      expect(out.status).toBe("running");
      expect(out.tail).toContain("boot-line");

      const stopRes = await app.handle(
        new Request(`http://localhost/api/processes/${started.processId}/stop`, {
          method: "POST",
        }),
      );
      expect(stopRes.status).toBe(200);
      const stopped = (await stopRes.json()) as { ok: boolean; stopped: boolean; status?: string };
      expect(stopped.ok).toBe(true);
      expect(stopped.stopped).toBe(true);
      expect(stopped.status).toBe("stopped");
      expect(
        emitted.some(
          (e) =>
            e.resource === "processes" &&
            e.action === "stopped" &&
            e.id === started.processId,
        ),
      ).toBe(true);

      const missingRes = await app.handle(
        new Request("http://localhost/api/processes/does-not-exist/output"),
      );
      expect(missingRes.status).toBe(404);

      const missingStop = await app.handle(
        new Request("http://localhost/api/processes/does-not-exist/stop", { method: "POST" }),
      );
      expect(missingStop.status).toBe(404);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });
});
