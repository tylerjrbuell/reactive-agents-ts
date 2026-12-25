import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Scope } from "effect";
import { makeBackgroundProcessService } from "@reactive-agents/tools";
import {
  BackgroundProcessRegistry,
  installBackgroundProcessRegistry,
  type CortexBackgroundProcessRecord,
} from "../services/background-process-registry.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

/**
 * Flood producer: a real child printing as fast as the pipe drains. Cortex runs the shell tool
 * in-process, so every stdout chunk is handled on the server's own event loop.
 */
const FLOOD = "seq 1 900000000";
const WINDOW_MS = 1500;
const TICK_MS = 20;
const TAIL_CAP_BYTES = 32 * 1024;
const STOP_BUDGET_MS = 5000;

interface FloodObservation {
  readonly record: CortexBackgroundProcessRecord;
  readonly events: number;
  readonly ticks: number;
  readonly stopped: boolean;
}

/** Start the flood through a Cortex registry view, observe for a window, then Stop it. */
async function observeFlood(): Promise<FloodObservation> {
  const emitted: string[] = [];
  installResourceEventEmitter((resource, action) => {
    emitted.push(`${resource}:${action ?? ""}`);
  });
  const scope = Effect.runSync(Scope.make());
  const service = await Effect.runPromise(makeBackgroundProcessService().pipe(Scope.extend(scope)));
  const registry = new BackgroundProcessRegistry(service);
  installBackgroundProcessRegistry(registry);
  const view = registry.viewFor({ sessionId: "flood-session" });
  if (!view) throw new Error("registry returned no process view");
  const started = await Effect.runPromise(view.start({ command: FLOOD }));
  try {
    let ticks = 0;
    const probe = setInterval(() => {
      ticks += 1;
    }, TICK_MS);
    await new Promise((r) => setTimeout(r, WINDOW_MS));
    clearInterval(probe);
    const record = (await registry.list()).find((p) => p.id === started.processId);
    if (!record) throw new Error("flooding process missing from registry");
    const eventsDuringFlood = emitted.length;
    // Stop is asked once and given a few seconds; the hard kill in `finally` ends the flood either way.
    const stopped = await Promise.race([
      registry.stop(started.processId).then((s) => s.stopped),
      new Promise<boolean>((r) => setTimeout(() => r(false), STOP_BUDGET_MS)),
    ]);
    return { record, events: eventsDuringFlood, ticks, stopped };
  } finally {
    try {
      process.kill(-started.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
    await Effect.runPromise(service.stopAll());
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
  }
}

// One flood run feeds every assertion: Stop under flood is slow while the loop is starved.
let observation: Promise<FloodObservation> | undefined;
const floodOnce = (): Promise<FloodObservation> => (observation ??= observeFlood());

describe("background shell output flood", () => {
  afterEach(() => {
    installResourceEventEmitter(null);
    installBackgroundProcessRegistry(null);
  });

  test("retained output stays under the byte cap with a truncated marker and events stay lifecycle-only", async () => {
    const obs = await floodOnce();
    expect(obs.record.status).toBe("running");
    expect(Buffer.byteLength(obs.record.tail, "utf8")).toBeLessThanOrEqual(TAIL_CAP_BYTES + 2048);
    expect(obs.record.truncated).toBe(true);
    // One `started` invalidation; never one per output chunk.
    expect(obs.events).toBeLessThanOrEqual(2);
  }, 60000);

  // Regression: `attachStream` in packages/tools/src/execution/background-process-service.ts once
  // consumed the pipe without backpressure, starving the server's event loop (1 timer tick in 1.5 s
  // instead of 75) and delaying Stop for 10+ s.
  test("the event loop keeps turning and Stop answers within its budget while a process floods output", async () => {
    const obs = await floodOnce();
    expect(obs.stopped).toBe(true);
    expect(obs.ticks).toBeGreaterThanOrEqual(Math.floor(WINDOW_MS / TICK_MS / 2));
  }, 60000);
});
