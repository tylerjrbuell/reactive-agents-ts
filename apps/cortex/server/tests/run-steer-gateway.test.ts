/**
 * Pins `POST /api/runs/:runId/steer` and the gateway-aware `/stop`, and the byte-stable Home Chat
 * multi-agent comms & wake protocol block.
 */
import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { Layer } from "effect";
import { openDatabase } from "../db/schema.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { runsRouter, type GatewayRunControl } from "../api/runs.js";
import { BOT_COMMS_PROTOCOL_BLOCK, buildBotCommsProtocolLines } from "../services/bot-delegation-prompt.js";

const noRunner = Layer.succeed(CortexRunnerService, {
  start: () => { throw new Error("unused"); },
  getActive: () => { throw new Error("unused"); },
} as unknown as CortexRunnerService["Type"]);

function fakeGateway(): { control: GatewayRunControl; steered: string[]; stopped: string[] } {
  const steered: string[] = [];
  const stopped: string[] = [];
  const control: GatewayRunControl = {
    isRunLive: (id) => id === "live-run" || id === "full-run",
    steerRun: (id, text) => {
      if (id === "full-run") return { live: true, receipt: { accepted: false, reason: "queue-full" } };
      if (id !== "live-run") return { live: false };
      steered.push(text);
      return { live: true, receipt: { accepted: true, id: "steer-1" } };
    },
    stopRun: async (id) => { stopped.push(id); return true; },
  };
  return { control, steered, stopped };
}

const post = (app: { handle: (r: Request) => Promise<Response> }, path: string, body: unknown) =>
  app.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("POST /api/runs/:runId/steer", () => {
  const db = openDatabase(":memory:");
  const gw = fakeGateway();
  const app = new Elysia().use(runsRouter(CortexStoreServiceLive(db), noRunner, undefined, undefined, undefined, gw.control));

  test("live gateway run: injects the trimmed guidance and returns the receipt", async () => {
    const res = await post(app, "/api/runs/live-run/steer", { text: "  focus on the failing test  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, receipt: { accepted: true, id: "steer-1" } });
    expect(gw.steered).toEqual(["focus on the failing test"]);
  });

  test("not live: 404 {ok:false}", async () => {
    const res = await post(app, "/api/runs/ended-run/steer", { text: "hello" });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, reason: "no-live-run" });
  });

  test("refused by the framework (queue full): 409; empty text: 422", async () => {
    const full = await post(app, "/api/runs/full-run/steer", { text: "again" });
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ ok: false, reason: "queue-full" });
    const empty = await post(app, "/api/runs/live-run/steer", { text: "   " });
    expect(empty.status).toBe(422);
    expect(gw.steered).toHaveLength(1);
  });

  test("without a gateway control the route answers 404, never throws", async () => {
    const bare = new Elysia().use(runsRouter(CortexStoreServiceLive(db), noRunner));
    expect((await post(bare, "/api/runs/live-run/steer", { text: "x" })).status).toBe(404);
  });

  test("/stop stops a live gateway run through its agent", async () => {
    const res = await post(app, "/api/runs/live-run/stop", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, runId: "live-run", kind: "stop", accepted: true });
    expect(gw.stopped).toEqual(["live-run"]);
  });
});

describe("Home Chat multi-agent comms & wake protocol block", () => {
  test("present, byte-stable and free of per-run interpolation", () => {
    const lines = buildBotCommsProtocolLines();
    expect(lines).toEqual([BOT_COMMS_PROTOCOL_BLOCK]);
    expect(buildBotCommsProtocolLines()[0]).toBe(lines[0]!);
    expect(BOT_COMMS_PROTOCOL_BLOCK).toContain("NEVER re-run the same task");
    expect(BOT_COMMS_PROTOCOL_BLOCK).toContain("runs.get");
    expect(BOT_COMMS_PROTOCOL_BLOCK).toContain("peer.reply");
    expect(BOT_COMMS_PROTOCOL_BLOCK).toContain("never blindly restart");
    expect(BOT_COMMS_PROTOCOL_BLOCK).not.toMatch(/\d{4}-\d{2}-\d{2}|\$\{|run-[0-9a-f]{6}/);
    expect(BOT_COMMS_PROTOCOL_BLOCK.length).toBe(807);
  });
});
