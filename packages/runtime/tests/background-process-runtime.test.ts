import { describe, expect, test } from "bun:test";
import { Effect, Layer, Scope } from "effect";
import { EventBus, EventBusLive, type BackgroundProcessCompletedEvent } from "@reactive-agents/core";
import { BackgroundProcessService } from "@reactive-agents/tools";
import {
  PROCESS_COMPLETED_EVENT_PREFIX,
  WaitService,
  makeRuntimeBackgroundProcessLayer,
  type WaitServiceApi,
} from "../src/index.js";

describe("Runtime BackgroundProcessService wiring", () => {
  test("delivers process.completed:<processId> to WaitService.deliverEvent on exit", async () => {
    const delivered: Array<{ dedupKey?: string; payload?: unknown }> = [];
    const completedEvents: BackgroundProcessCompletedEvent[] = [];

    const fakeWaitService: WaitServiceApi = {
      registerWait: () => Effect.die("unused"),
      awaitWait: () => Effect.die("unused"),
      deliverEvent: (input) => {
        delivered.push({ dedupKey: input.dedupKey, payload: input.payload });
        return Effect.succeed({
          delivered: true,
          alreadyResolved: false,
          wait: {
            waitId: "w-1",
            dedupKey: input.dedupKey ?? "k",
            eventName: "process.completed",
            deadlineAt: Date.now() + 60_000,
            status: "resolved_event",
            payload: input.payload,
            createdAt: Date.now(),
            resolvedAt: Date.now(),
          },
        });
      },
      cancelWait: () => Effect.die("unused"),
      getWait: () => Effect.succeed(undefined),
      getWaitByDedupKey: () => Effect.succeed(undefined),
      listWaits: () => Effect.succeed([]),
    };

    const testLayer = makeRuntimeBackgroundProcessLayer({ killGraceMs: 150 }).pipe(
      Layer.provideMerge(EventBusLive),
      Layer.provideMerge(Layer.succeed(WaitService, fakeWaitService)),
    );

    const scope = await Effect.runPromise(Scope.make());
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.on("BackgroundProcessCompleted", (ev) =>
            Effect.sync(() => {
              completedEvents.push(ev);
            }),
          );
          const svc = yield* BackgroundProcessService;
          const started = yield* svc.start({
            command: "echo wake-up-ok",
            taskId: "bot-task-1",
          });

          const deadline = Date.now() + 5_000;
          while (delivered.length === 0 && Date.now() < deadline) {
            yield* Effect.sleep("25 millis");
          }

          expect(delivered.length).toBe(1);
          expect(delivered[0]?.dedupKey).toBe(
            `${PROCESS_COMPLETED_EVENT_PREFIX}${started.processId}`,
          );
          const payload = delivered[0]?.payload as BackgroundProcessCompletedEvent;
          expect(payload.status).toBe("completed");
          expect(payload.exitCode).toBe(0);
          expect(payload.tail).toContain("wake-up-ok");
          expect(completedEvents.length).toBe(1);
        }).pipe(Effect.provide(testLayer), Scope.extend(scope)),
      );
    } finally {
      await Effect.runPromise(
        Scope.close(scope, { _tag: "Success", value: undefined } as never),
      );
    }
  });
});
