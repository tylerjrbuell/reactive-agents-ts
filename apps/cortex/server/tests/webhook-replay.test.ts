// Run: bun run repo test apps/cortex/server/tests/webhook-replay.test.ts
// Webhook Reflex ingress replay protection (QA round 6, P1-2).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { createTrigger, listTriggerFirings } from "../services/triggers.js";
import { handleWebhookIngress } from "../services/stimulus/webhook-ingress.js";
import type { Stimulus } from "../services/stimulus/types.js";

const SECRET = "whsec-replay-test-secret";
const BODY = JSON.stringify({ type: "page.updated", entity: { id: "p1" } });

const hmac = (data: string): string =>
  crypto.createHmac("sha256", SECRET).update(data).digest("hex");

const nowSec = (): number => Math.floor(Date.now() / 1000);

function seedAutonomic(db: Database): void {
  createGatewayAgent(
    db,
    "inbox-bot",
    "Inbox Bot",
    JSON.stringify({
      provider: "ollama",
      model: "qwen3:4b",
      prompt: "x",
      autonomic: { manifest: { schemaVersion: "1", id: "inbox-bot", name: "Inbox Bot", autonomy: { defaultAction: "deny" } } },
    }),
    null,
    "gateway",
  );
}

describe("webhook ingress replay protection", () => {
  let db: Database;
  let emitted: Stimulus[];
  let clock: number;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    seedAutonomic(db);
    emitted = [];
    clock = Date.now();
  });
  afterEach(() => db.close());

  async function mint(requireTimestamp?: boolean): Promise<string> {
    const created = await Effect.runPromise(
      createTrigger(db, {
        autonomicId: "inbox-bot",
        name: "Signed",
        kind: "webhook",
        config: {
          webhook: {
            secretRef: "HOOK_SECRET",
            eventTypePath: "type",
            ...(requireTimestamp === undefined ? {} : { requireTimestamp }),
          },
        },
        promptTemplate: "Handle {{event.name}}",
      }),
    );
    if (!created.ok) throw new Error("trigger create failed");
    return created.trigger.id;
  }

  const send = (id: string, headers: Record<string, string>, body = BODY) =>
    Effect.runPromise(
      handleWebhookIngress(db, id, body, new Headers(headers), {
        secretResolver: (ref) => (ref === "HOOK_SECRET" ? SECRET : undefined),
        onStimulus: (s) => { emitted.push(s); },
        now: () => clock,
      }),
    );

  it("legacy body-only signature is still accepted once, replay is rejected with 409", async () => {
    const id = await mint();
    const h = { "x-cortex-signature-256": `sha256=${hmac(BODY)}` };
    const first = await send(id, h);
    expect(first.status).toBe(200);
    const second = await send(id, h);
    expect(second.status).toBe(409);
    expect((second.body as { code: string }).code).toBe("replay");
    expect(emitted.length).toBe(1);
    const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: id }));
    expect(firings.filter((f) => f.outcome === "matched").length).toBe(1);
  });

  it("timestamped request signs `${timestamp}.${rawBody}`; replay inside window is 409", async () => {
    const id = await mint();
    const ts = String(Math.floor(clock / 1000));
    const h = { "x-cortex-timestamp": ts, "x-cortex-signature-256": hmac(`${ts}.${BODY}`) };
    expect((await send(id, h)).status).toBe(200);
    const again = await send(id, h);
    expect(again.status).toBe(409);
    expect(emitted.length).toBe(1);
  });

  it("two distinct timestamps for the same body both fire", async () => {
    const id = await mint();
    const t1 = String(Math.floor(clock / 1000));
    const t2 = String(Math.floor(clock / 1000) + 1);
    expect((await send(id, { "x-cortex-timestamp": t1, "x-cortex-signature-256": hmac(`${t1}.${BODY}`) })).status).toBe(200);
    expect((await send(id, { "x-cortex-timestamp": t2, "x-cortex-signature-256": hmac(`${t2}.${BODY}`) })).status).toBe(200);
    expect(emitted.length).toBe(2);
  });

  it("stale and future timestamps are rejected with stale-timestamp", async () => {
    const id = await mint();
    for (const delta of [-6 * 60, 6 * 60]) {
      const ts = String(Math.floor(clock / 1000) + delta);
      const res = await send(id, { "x-cortex-timestamp": ts, "x-cortex-signature-256": hmac(`${ts}.${BODY}`) });
      expect(res.status).toBe(401);
      expect((res.body as { code: string }).code).toBe("stale-timestamp");
    }
    expect(emitted.length).toBe(0);
  });

  it("malformed timestamp is rejected", async () => {
    const id = await mint();
    const res = await send(id, { "x-cortex-timestamp": "yesterday", "x-cortex-signature-256": hmac(`yesterday.${BODY}`) });
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("stale-timestamp");
  });

  it("tampered timestamp header fails the signature", async () => {
    const id = await mint();
    const signedTs = String(Math.floor(clock / 1000));
    const sentTs = String(Math.floor(clock / 1000) + 30);
    const res = await send(id, { "x-cortex-timestamp": sentTs, "x-cortex-signature-256": hmac(`${signedTs}.${BODY}`) });
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("invalid-signature");
  });

  it("a timestamp header does not accept a body-only signature", async () => {
    const id = await mint();
    const ts = String(Math.floor(clock / 1000));
    const res = await send(id, { "x-cortex-timestamp": ts, "x-cortex-signature-256": hmac(BODY) });
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("invalid-signature");
  });

  it("requireTimestamp rejects legacy body-only requests", async () => {
    const id = await mint(true);
    const res = await send(id, { "x-cortex-signature-256": hmac(BODY) });
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("timestamp-required");
    const ts = String(Math.floor(clock / 1000));
    expect((await send(id, { "x-cortex-timestamp": ts, "x-cortex-signature-256": hmac(`${ts}.${BODY}`) })).status).toBe(200);
  });

  it("forged requests do not poison the replay record", async () => {
    const id = await mint();
    const bad = { "x-cortex-signature-256": "sha256=deadbeef" };
    expect((await send(id, bad)).status).toBe(401);
    expect((await send(id, bad)).status).toBe(401);
    expect((await send(id, { "x-cortex-signature-256": hmac(BODY) })).status).toBe(200);
  });

  it("timestamped records expire after the window; legacy records last 24h", async () => {
    const id = await mint();
    const ts = String(Math.floor(clock / 1000));
    const stamped = { "x-cortex-timestamp": ts, "x-cortex-signature-256": hmac(`${ts}.${BODY}`) };
    const legacy = { "x-cortex-signature-256": hmac(BODY) };
    expect((await send(id, legacy)).status).toBe(200);
    expect((await send(id, stamped)).status).toBe(200);

    // 11 minutes later: stamped replay is now a stale-timestamp (rejected), legacy still deduped.
    clock += 11 * 60 * 1000;
    expect((await send(id, stamped)).status).toBe(401);
    expect((await send(id, legacy)).status).toBe(409);

    // 25h later: legacy retention elapsed, records pruned.
    clock += 25 * 60 * 60 * 1000;
    expect((await send(id, legacy)).status).toBe(200);
    const left = db.prepare("SELECT COUNT(*) AS n FROM cortex_webhook_replays").get() as { n: number };
    expect(left.n).toBe(1);
  });

  it("unsigned opt-in triggers (allowUnsigned, no secretRef) are unchanged and not deduped", async () => {
    const created = await Effect.runPromise(
      createTrigger(db, {
        autonomicId: "inbox-bot",
        name: "Open",
        kind: "webhook",
        config: { webhook: { allowUnsigned: true } },
        promptTemplate: "x",
      }),
    );
    if (!created.ok) throw new Error("create failed");
    expect((await send(created.trigger.id, {})).status).toBe(200);
    expect((await send(created.trigger.id, {})).status).toBe(200);
  });
});
