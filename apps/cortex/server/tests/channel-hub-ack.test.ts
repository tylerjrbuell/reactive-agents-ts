// Run: bun run repo test apps/cortex/server/tests/channel-hub-ack.test.ts
//
// Route acknowledgements: no source makes a model call (narration is the default, canned is the other;
// the framework resolves a saved `model` to narration). New Telegram routes default to narration only when
// the owner set none. The activity feed folds each ack with its source and keeps rows stored before the
// model-written ack was retired readable.
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import type { RouteSpecInput } from "@reactive-agents/channels";
import type { AgentEvent } from "@reactive-agents/core";
import { applySchema } from "../db/schema.js";
import { makeHubActivityStore } from "../db/hub-activity-queries.js";
import { planMigration } from "../services/channel-hub-migration.js";
import { withDefaultAck } from "../services/channel-ack-default.js";
import { HubActivityTracker } from "../services/channel-hub-activity.js";

const CH = "ch-ack00001";
const AGENT = "gateway-1";

const savedConfig = () => ({
  provider: "test",
  model: "test-model",
  tools: [],
  approvalPolicy: { mode: "detach", tools: [], commands: [] },
  askBeforeRiskyTools: true,
  memory: { working: true, episodic: false, semantic: false },
  maxIterations: 4,
  channels: [{ id: CH, kind: "telegram", label: "Support" }],
  gateway: { accessControl: { accessPolicy: "open", allowedSenders: ["telegram:1"] } },
});

describe("default ack for new routes", () => {
  const base: RouteSpecInput = { id: "r", match: { channelId: CH }, target: { agentId: AGENT } };
  it("a Telegram route with no ack gets source narration; an explicit ack (even false or source model) is kept; other platforms are untouched", () => {
    expect(withDefaultAck(base, "telegram").ack).toEqual({ source: "narration" });
    expect(withDefaultAck({ ...base, ack: { source: "model" } }, "telegram").ack).toEqual({ source: "model" });
    expect(withDefaultAck({ ...base, ack: false }, "telegram").ack).toBe(false);
    expect(withDefaultAck({ ...base, ack: { text: "Hi" } }, "telegram").ack).toEqual({ text: "Hi" });
    expect(withDefaultAck(base, "signal")).toBe(base);
    expect(withDefaultAck(base, "webhook")).toBe(base);
  });
  it("migration gives a Telegram route the narration ack", () => {
    const plan = planMigration([{ agentId: AGENT, name: "Bot", status: "active", agentType: "gateway", config: savedConfig() }]);
    expect(plan.routes[0]?.spec.ack).toEqual({ source: "narration" });
  });
});

describe("activity feed", () => {
  it("folds ChannelTurnAcknowledged with its source", () => {
    const t = new HubActivityTracker(() => 1);
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "owner", source: "narration" });
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "sender" });
    expect(t.snapshot().map((a) => [a.kind, a.detail])).toEqual([
      ["acknowledged", "acknowledged (canned, sender)"],
      ["acknowledged", "acknowledged (narration, owner)"],
    ]);
  });

  it("shows the text sent and its source when the event carries it or the route's canned text is known", () => {
    const canned = { ack: { source: "canned", text: "Hold on" } };
    const t = new HubActivityTracker(() => 1, () => undefined, undefined, (routeId) => (routeId === "c" ? canned.ack : routeId === "d" ? { source: "narration" } : undefined));
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "owner", source: "narration", text: "Checking the docs first." } as AgentEvent);
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "c", role: "owner", source: "canned" });
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "d", role: "owner", source: "canned" });
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "owner", source: "narration" });
    const [bare, def, cannedRow, narrated] = t.snapshot();
    expect(narrated?.detail).toBe('acknowledged (narration, owner): "Checking the docs first."');
    expect(cannedRow?.detail).toBe('acknowledged (canned, owner): "Hold on"');
    expect(def?.detail).toBe('acknowledged (canned, owner): "Still working on it…"');
    expect(bare?.detail).toBe("acknowledged (narration, owner)");
  });

  it("truncates long ack text", () => {
    const t = new HubActivityTracker(() => 1);
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "owner", source: "narration", text: "x".repeat(200) } as AgentEvent);
    const [a] = t.snapshot();
    expect(a?.detail.length).toBeLessThan(130);
    expect(a?.detail).toContain("…");
  });

  it("a row stored before the retirement keeps its old wording, and new events never produce it", () => {
    const db = new Database(":memory:");
    applySchema(db);
    db.run(
      "INSERT INTO cortex_hub_activity (at, kind, channel_id, route_id, detail, ack_reason, ack_ms, simulated) VALUES (1, 'acknowledged', NULL, 'r', 'acknowledged (canned, owner; model ack fell back: timeout after 12.0s)', 'timeout', 12000, 0)",
    );
    const store = makeHubActivityStore(db);
    expect(store.loadFeed(5).map((a) => a.detail)).toEqual(["acknowledged (canned, owner; model ack fell back: timeout after 12.0s)"]);
    const t = new HubActivityTracker(() => 2, undefined, store);
    t.observe({ _tag: "ChannelTurnAcknowledged", routeId: "r", role: "owner", source: "narration", text: "Looking into it." } as AgentEvent);
    const rows = store.loadFeed(5);
    expect(rows.map((a) => a.detail)).toEqual([
      "acknowledged (canned, owner; model ack fell back: timeout after 12.0s)",
      'acknowledged (narration, owner): "Looking into it."',
    ]);
    expect(db.query<{ ack_reason: string | null; ack_ms: number | null }, []>("SELECT ack_reason, ack_ms FROM cortex_hub_activity WHERE id = 2").get()).toEqual({ ack_reason: null, ack_ms: null });
    db.close();
  });
});
