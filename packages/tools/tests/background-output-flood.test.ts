import { describe, expect, test } from "bun:test";
import { Effect, Scope } from "effect";
import {
  makeBackgroundProcessService,
  type BackgroundProcessCompletedEvent,
} from "../src/index.js";

/** Real flooding child: prints as fast as the pipe drains, handled on this process's own event loop. */
const FLOOD = "seq 1 900000000";
const WINDOW_MS = 1500;
const TICK_MS = 20;
const STOP_BUDGET_MS = 5000;

describe("background output flood backpressure", () => {
  test("a flooding child leaves the event loop turning; stop and the exit event stay prompt; tail stays capped", async () => {
    const scope = Effect.runSync(Scope.make());
    const exits: BackgroundProcessCompletedEvent[] = [];
    const service = await Effect.runPromise(
      makeBackgroundProcessService({ onExit: (ev) => void exits.push(ev) }).pipe(Scope.extend(scope)),
    );
    const started = await Effect.runPromise(service.start({ command: FLOOD }));
    try {
      let ticks = 0;
      const probe = setInterval(() => {
        ticks += 1;
      }, TICK_MS);
      await new Promise((r) => setTimeout(r, WINDOW_MS));
      clearInterval(probe);

      const [during] = await Effect.runPromise(service.list());
      const stopStart = Date.now();
      const stopped = await Promise.race([
        Effect.runPromise(service.stop(started.processId)).then((s) => s.stopped),
        new Promise<boolean>((r) => setTimeout(() => r(false), STOP_BUDGET_MS)),
      ]);
      const stopMs = Date.now() - stopStart;

      expect(ticks).toBeGreaterThanOrEqual(Math.floor(WINDOW_MS / TICK_MS / 2));
      expect(stopped).toBe(true);
      expect(stopMs).toBeLessThan(STOP_BUDGET_MS);
      expect(exits.length).toBe(1);
      expect(exits[0]!.status).toBe("stopped");
      expect(during!.truncated).toBe(true);
      expect(Buffer.byteLength(during!.tail, "utf8")).toBeLessThanOrEqual(32 * 1024 + 2048);
    } finally {
      try {
        process.kill(-started.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      await Effect.runPromise(service.stopAll());
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  }, 30000);
});
