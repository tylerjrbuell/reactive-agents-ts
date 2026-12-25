// Run: bun test apps/cortex/server/tests/sub-agent-approval-channels.test.ts --timeout 30000
//
// A bot on a channel builds with the `detach` policy its config sets, so its sub-agent can wait for a
// person there too. Both hosts of a channel (the gateway channel host and the channel hub) and a
// delegated peer run list that wait in Cortex while the agent lives, and end it with the agent.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import type { DelegationBrief } from "@reactive-agents/runtime";
import { createGatewayAgent } from "../db/queries.js";
import { applySchema } from "../db/schema.js";
import { ChannelHub } from "../services/channel-hub.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { createLivePeerBotExecutor } from "../services/fleet-peer-executor.js";
import { GatewayChannelHost, type ToBuildParams } from "../services/gateway-channel-host.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";
import { scriptedChannel, type ScriptedChannel } from "./helpers/scripted-channel.js";
import { delegationIn, ROOT_PROMPT, rowWhere, subAgentRow, until, type Delegation } from "./helpers/sub-agent-delegation.js";

const CH = "ch-sub0001";
const BOT = "gateway-1";
let root: string;
let db: Database;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-sub-channel-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
});

const ingest = () => CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive));
const built = (ch: ScriptedChannel) => () => ({ adapters: [ch.adapter], webhooks: [], skipped: [] });
const botConfig = (d: Delegation) => {
  const { testScenario: _scripted, ...config } = d.config;
  return {
    ...config,
    memory: { working: true, episodic: false, semantic: false },
    channels: [{ id: CH, kind: "telegram", label: "Support" }],
    gateway: { accessControl: { accessPolicy: "open", allowedSenders: ["telegram:1"] } },
  };
};
/** Bots take no scripted model from their config, so it is added to the built params here. */
const scripted = (d: Delegation): ToBuildParams => (input) => ({ ...gatewayConfigToBuildParams(input), testScenario: d.config.testScenario as never });

/** The two places a channel's agent lives, behind one shape. */
const hosts = {
  "channel host": async (d: Delegation, ch: ScriptedChannel) => {
    const host = new GatewayChannelHost(db, ingest(), scripted(d), built(ch));
    await host.sync(BOT, "Bot", botConfig(d));
    expect(host.isHosted(BOT)).toBe(true);
    return { stop: () => host.destroy() };
  },
  "channel hub": async (d: Delegation, ch: ScriptedChannel) => {
    createGatewayAgent(db, BOT, "Bot", JSON.stringify(botConfig(d)), null, "gateway");
    const hub = new ChannelHub({ db, ingestLayer: ingest(), toBuildParams: scripted(d), makeAdapters: built(ch) });
    await hub.start();
    return { stop: () => hub.stop() };
  },
} as const;

let stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** Say `ROOT_PROMPT` on the channel until the bot's sub-agent asks (the host may still be subscribing). */
const askOverChannel = async (ch: ScriptedChannel, name: string) => {
  const timer = setInterval(() => ch.push("1", ROOT_PROMPT, "m-1"), 200);
  try {
    return await subAgentRow(name);
  } finally {
    clearInterval(timer);
  }
};

for (const [where, open] of Object.entries(hosts)) {
  describe(`a bot on a channel (${where}) whose sub-agent needs approval`, () => {
    const tag = where.replace(" ", "-");

    it("is listed under the bot and answered in Cortex, and the bot replies", async () => {
      const d = delegationIn(root, tag, [`${tag}-kid`]);
      const ch = scriptedChannel(CH);
      const { stop } = await open(d, ch);
      stops.push(stop);
      const row = await askOverChannel(ch, `${tag}-kid`);
      expect(row).toMatchObject({ agentId: BOT, toolName: "file-write" });
      expect(await durableApprovals.decide(row.runId, "approved", undefined, row.gateId)).toEqual({ ok: true });
      await until(() => ch.sent.at(-1), "the bot's reply");
      expect(existsSync(d.fileOf(`${tag}-kid`))).toBe(true);
      expect(await rowWhere((r) => r.agentId === BOT)()).toBeUndefined();
    }, 30_000);

    it("stopping the bot ends the run and the wait and leaves no source behind", async () => {
      const d = delegationIn(root, `${tag}-stop`, [`${tag}-stopped`]);
      const ch = scriptedChannel(CH);
      const watch = spyOn(durableApprovals, "watchLive");
      const { stop } = await open(d, ch);
      const row = await askOverChannel(ch, `${tag}-stopped`);
      const agent = watch.mock.calls[0]![0].agent as unknown as { activeRunIds(): readonly string[] };
      watch.mockRestore();
      expect(agent.activeRunIds()).toHaveLength(1);
      expect(await Promise.race([stop().then(() => "stopped"), new Promise((r) => setTimeout(() => r("still hanging"), 12_000))])).toBe("stopped");
      expect(agent.activeRunIds()).toEqual([]); // the run ended; it is not left waiting on a disposed agent
      expect(await rowWhere((r) => r.gateId === row.gateId)()).toBeUndefined();
      expect(await durableApprovals.decide(row.runId, "approved", undefined, row.gateId)).toMatchObject({ ok: false, code: "not-found" });
      expect(existsSync(d.fileOf(`${tag}-stopped`))).toBe(false);
    }, 30_000);
  });
}

describe("a delegated peer run", () => {
  it("watches its agent for live waits as a durable one, until the run ends", async () => {
    const d = delegationIn(root, "peer", ["peer-kid"]);
    createGatewayAgent(db, "peer-a", "Peer", JSON.stringify(botConfig(d)), null, "gateway");
    const watched: string[] = [];
    const watchLive = durableApprovals.watchLive;
    const spy = spyOn(durableApprovals, "watchLive").mockImplementation((source) => {
      watched.push(`watch:${source.agentId}:durable=${source.durable}`);
      const off = watchLive(source);
      return () => {
        watched.push(`unwatch:${source.agentId}`);
        off();
      };
    });
    const agent = {
      agentId: "peer-a",
      listPendingApprovals: async () => [],
      run: async () => (watched.push("run"), { success: true, output: "done", metadata: {} }),
      dispose: async () => undefined,
    };
    const brief: DelegationBrief = {
      schemaVersion: "c5-delegation-brief.v1", delegationId: "leg-1", parentTaskId: "parent", childName: "peer-a", objective: "go",
      budget: {}, policy: { access: "inherit" }, depth: 1, maxDepth: 2,
    } as DelegationBrief;
    try {
      const exec = createLivePeerBotExecutor(db, undefined, undefined, { buildAgent: async () => agent as never });
      await Effect.runPromise(
        exec(brief, { delegationId: "leg-1", peerBotId: "peer-a", verb: "delegate_to_bot", objective: "go" }, { peerBotId: "peer-a", allowedVerbs: ["delegate_to_bot"] }),
      );
      expect(watched).toEqual(["watch:peer-a:durable=true", "run", "unwatch:peer-a"]);
    } finally {
      spy.mockRestore();
    }
  });
});
