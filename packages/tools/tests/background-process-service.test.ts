import { describe, expect, test } from "bun:test";
import { Effect, Layer, Scope } from "effect";
import {
  EventBus,
  EventBusLive,
  type BackgroundProcessCompletedEvent,
  type BackgroundProcessStartedEvent,
} from "@reactive-agents/core";
import {
  BackgroundProcessService,
  BackgroundProcessServiceLive,
  createManageProcessesHandler,
  createManageProcessesTool,
  makeBackgroundProcessService,
  shellExecuteHandler,
  shellExecuteToolFor,
} from "../src/index.js";

const waitFor = async (predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
};

describe("BackgroundProcessService", () => {
  test("start returns immediately and transitions to completed with tail and durationMs", async () => {
    const completed: BackgroundProcessCompletedEvent[] = [];
    const started: BackgroundProcessStartedEvent[] = [];

    const program = Effect.scoped(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("BackgroundProcessStarted", (ev) =>
          Effect.sync(() => {
            started.push(ev);
          }),
        );
        yield* bus.on("BackgroundProcessCompleted", (ev) =>
          Effect.sync(() => {
            completed.push(ev);
          }),
        );

        const svc = yield* BackgroundProcessService;
        const t0 = Date.now();
        const res = yield* svc.start({
          command: "echo start; sleep 0.15; echo done",
          label: "echo-job",
          taskId: "task-1",
        });
        const elapsedStart = Date.now() - t0;

        expect(res.status).toBe("running");
        expect(res.processId.length).toBeGreaterThan(0);
        expect(res.pid).toBeGreaterThan(0);
        expect(res.label).toBe("echo-job");
        expect(elapsedStart).toBeLessThan(120);

        yield* Effect.promise(() => waitFor(() => completed.length === 1));

        const list = yield* svc.list("task-1");
        const snap = list.find((p) => p.processId === res.processId);
        expect(snap).toBeDefined();
        expect(snap?.status).toBe("completed");
        expect(snap?.exitCode).toBe(0);
        expect(snap?.durationMs).toBeGreaterThanOrEqual(0);
        expect(snap?.tail).toContain("start");
        expect(snap?.tail).toContain("done");

        const out = yield* svc.getOutput(res.processId, 10);
        expect(out?.status).toBe("completed");
        expect(out?.lines.join("\n")).toContain("done");

        expect(started.length).toBe(1);
        expect(started[0]?.processId).toBe(res.processId);
        expect(completed[0]?.status).toBe("completed");
        expect(completed[0]?.exitCode).toBe(0);
      }),
    ).pipe(
      Effect.provide(BackgroundProcessServiceLive.pipe(Layer.provideMerge(EventBusLive))),
    );

    await Effect.runPromise(program);
  });

  test("records failed status and exitCode for non-zero exit and captures stderr", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({
          command: "echo boom 1>&2; exit 7",
          taskId: "task-fail",
        }),
      );

      await waitFor(() => events.length === 1);
      expect(events[0]?.processId).toBe(started.processId);
      expect(events[0]?.status).toBe("failed");
      expect(events[0]?.exitCode).toBe(7);
      expect(events[0]?.tail).toContain("boom");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("bounded ring buffer caps lines and bytes", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          maxLines: 50,
          maxBytes: 2048,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({
          command: "i=1; while [ $i -le 300 ]; do echo line-$i-01234567890123456789; i=$((i+1)); done",
        }),
      );

      await waitFor(() => events.length === 1);
      const out = await Effect.runPromise(svc.getOutput(started.processId, 500));
      expect(out).toBeDefined();
      expect(out!.lines.length).toBeLessThanOrEqual(50);
      expect(out!.truncated).toBe(true);
      expect(out!.tail.length).toBeLessThanOrEqual(2048);
      expect(out!.tail).toContain("line-300");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("stop(processId) terminates a long-running process cleanly", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 200,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({ command: "sleep 30", label: "sleeper" }),
      );
      expect(started.status).toBe("running");

      const stopRes = await Effect.runPromise(svc.stop(started.processId));
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.status).toBe("stopped");

      await waitFor(() => events.length === 1);
      expect(events[0]?.status).toBe("stopped");

      const list = await Effect.runPromise(svc.list());
      const snap = list.find((p) => p.processId === started.processId);
      expect(snap?.status).toBe("stopped");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("timeoutMs kills process and marks status timed_out", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 150,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      await Effect.runPromise(
        svc.start({ command: "sleep 30", timeoutMs: 120 }),
      );

      await waitFor(() => events.length === 1);
      expect(events[0]?.status).toBe("timed_out");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("manage-processes tool supports list, output, stop without await polling", async () => {
    const def = createManageProcessesTool();
    expect(def.name).toBe("manage-processes");
    const actionParam = def.parameters.find((p) => p.name === "action");
    expect(actionParam?.enum).toEqual(["list", "output", "stop"]);

    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({ killGraceMs: 150 }).pipe(Scope.extend(scope)),
      );
      const handler = createManageProcessesHandler({
        list: () => svc.list(),
        output: (processId, tailLines) => svc.getOutput(processId, tailLines),
        stop: (processId) => svc.stop(processId),
      });

      const started = await Effect.runPromise(
        svc.start({ command: "echo hello-bg; sleep 10", label: "bg-1" }),
      );

      const listRes = (await Effect.runPromise(handler({ action: "list" }))) as {
        processes: Array<{ processId: string; status: string }>;
      };
      expect(listRes.processes.some((p) => p.processId === started.processId)).toBe(true);

      await waitFor(async () => {
        const out = await Effect.runPromise(svc.getOutput(started.processId, 10));
        return out?.tail.includes("hello-bg") ?? false;
      });

      const outRes = (await Effect.runPromise(
        handler({ action: "output", processId: started.processId, tailLines: 20 }),
      )) as { processId: string; tail: string };
      expect(outRes.processId).toBe(started.processId);
      expect(outRes.tail).toContain("hello-bg");

      const stopRes = (await Effect.runPromise(
        handler({ action: "stop", processId: started.processId }),
      )) as { stopped: boolean; status: string };
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.status).toBe("stopped");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("shell-execute definition exposes additive background, label, and isDaemon params", () => {
    const def = shellExecuteToolFor();
    const names = def.parameters.map((p) => p.name);
    expect(names).toContain("command");
    expect(names).toContain("background");
    expect(names).toContain("label");
    expect(names).toContain("isDaemon");
    expect(def.parameters.find((p) => p.name === "background")?.required).toBe(false);
    expect(def.parameters.find((p) => p.name === "label")?.required).toBe(false);
    expect(def.parameters.find((p) => p.name === "isDaemon")?.required).toBe(false);
  });

  test("shell-execute default (background: false) blocks normally; background: true returns processId immediately", async () => {
    const blocking = (await Effect.runPromise(
      shellExecuteHandler()({ command: "echo sync-ok" }),
    )) as { executed: boolean; output: string; exitCode: number };
    expect(blocking.executed).toBe(true);
    expect(blocking.output).toContain("sync-ok");
    expect(blocking.exitCode).toBe(0);

    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 150,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const t0 = Date.now();
      const bg = (await Effect.runPromise(
        shellExecuteHandler({
          backgroundProcessService: svc,
          additionalCommands: ["sleep"],
        })({
          command: "echo bg-ok; sleep 0.15",
          background: true,
          label: "my-bg",
          isDaemon: false,
        }),
      )) as { processId: string; status: string; message: string };
      const elapsed = Date.now() - t0;

      expect(bg.status).toBe("running");
      expect(typeof bg.processId).toBe("string");
      expect(bg.message).toContain("manage-processes");
      expect(elapsed).toBeLessThan(120);

      await waitFor(() => events.length === 1);
      expect(events[0]?.processId).toBe(bg.processId);
      expect(events[0]?.status).toBe("completed");
      expect(events[0]?.tail).toContain("bg-ok");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });
});
