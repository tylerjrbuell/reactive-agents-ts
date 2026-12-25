// Run: bun run repo test apps/cortex/server/tests/webhook-signing.test.ts
// Real HTTP requests through the real Elysia triggers router, no injected secret resolver: the
// generated secret goes create -> Cortex key store -> resolver -> HMAC check.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { triggersRouter } from "../api/triggers.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import type { Stimulus } from "../services/stimulus/types.js";

const AUTONOMIC = "inbox-bot";

function seedAutonomic(db: Database): void {
  createGatewayAgent(
    db,
    AUTONOMIC,
    "Inbox Bot",
    JSON.stringify({ provider: "ollama", model: "qwen3:4b", prompt: "Triage" }),
    null,
    "gateway",
  );
}

const sign = (secret: string, body: string): string =>
  `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

describe("webhook Reflex signing (safe by default)", () => {
  let db: Database;
  let dir: string;
  let store: ProviderKeyStore;
  let emitted: Stimulus[];
  let app: ReturnType<typeof triggersRouter>;

  const call = (path: string, init: RequestInit = {}): Promise<Response> =>
    Promise.resolve(app.handle(new Request(`http://localhost/api/triggers${path}`, init)));
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const create = async (config: Record<string, unknown> = {}) => {
    const res = await call("/", json({ autonomicId: AUTONOMIC, name: "Signed hook", kind: "webhook", config }));
    return { res, body: (await res.json()) as Record<string, any> };
  };
  const post = (id: string, payload: string, headers: Record<string, string> = {}) =>
    call(`/webhook/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: payload,
    });
  const firingReasons = (id: string): string[] =>
    (db.prepare("SELECT reason FROM cortex_trigger_firings WHERE trigger_id = ?").all(id) as { reason: string }[]).map((r) => r.reason);

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    seedAutonomic(db);
    dir = mkdtempSync(join(tmpdir(), "cortex-webhook-signing-"));
    store = new ProviderKeyStore({ dir, env: {} });
    installProviderKeyStore(store);
    emitted = [];
    app = triggersRouter(db, { db }, { onStimulus: (s) => { emitted.push(s); } });
  });

  afterEach(() => {
    installProviderKeyStore(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creating a webhook generates a signing secret behind a secretRef and shows it once", async () => {
    const { res, body } = await create();
    expect(res.status).toBe(201);
    const secret = body.signingSecret as string;
    expect(typeof secret).toBe("string");
    expect(secret.length).toBeGreaterThanOrEqual(32);
    const ref = body.trigger.config.webhook.secretRef as string;
    expect(ref).toBeTruthy();
    expect(ref).not.toContain(secret);
    expect(body.trigger.config.webhook.allowUnsigned).toBe(false);
    expect(body.trigger.config.webhookSigningHeader).toBe("x-cortex-signature-256");
    expect(JSON.stringify(body.trigger)).not.toContain(secret);

    // Never again: detail, list and the stored row carry no secret.
    const id = body.trigger.id as string;
    expect(await (await call(`/${id}`)).text()).not.toContain(secret);
    expect(await (await call("/")).text()).not.toContain(secret);
    const row = db.prepare("SELECT * FROM cortex_triggers WHERE trigger_id = ?").get(id);
    expect(JSON.stringify(row)).not.toContain(secret);
    // It lives in the key store, where the ingress resolver reads it.
    expect(store.getSecret(`trigger:${ref}`)).toBe(secret);
  });

  it("rejects an unsigned or badly signed POST with 401 and accepts the right HMAC, logged as verified", async () => {
    const { body } = await create();
    const id = body.trigger.id as string;
    const secret = body.signingSecret as string;
    const payload = JSON.stringify({ type: "thing.happened" });

    expect((await post(id, payload)).status).toBe(401);
    expect((await post(id, payload, { "x-cortex-signature-256": "sha256=deadbeef" })).status).toBe(401);
    expect((await post(id, payload, { "x-cortex-signature-256": sign("wrong-secret", payload) })).status).toBe(401);
    expect(emitted.length).toBe(0);
    expect(firingReasons(id)).toEqual([]);

    const ok = await post(id, payload, { "x-cortex-signature-256": sign(secret, payload) });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.outcome).toBe("matched");
    expect(okBody.signature).toBe("verified");
    expect(emitted.length).toBe(1);
    expect(firingReasons(id)[0]).toContain("verified and matched");
  });

  it("an explicit allowUnsigned Reflex accepts an unsigned POST and logs it as unsigned, accepted by opt-in", async () => {
    const { res, body } = await create({ webhook: { allowUnsigned: true } });
    expect(res.status).toBe(201);
    expect(body.signingSecret).toBeUndefined();
    expect(body.trigger.config.webhook.secretRef).toBeUndefined();
    const id = body.trigger.id as string;

    const ok = await post(id, JSON.stringify({ hello: "world" }));
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.signature).toBe("unsigned-opt-in");
    expect(emitted.length).toBe(1);
    const reason = firingReasons(id)[0]!;
    expect(reason).toContain("unsigned, accepted by opt-in");
    expect(reason).not.toContain("verified and matched");
  });

  it("a legacy webhook row with no secretRef and no flag is closed until the migration marks it as an explicit opt-in", async () => {
    const now = Date.now();
    const insert = (id: string, config: unknown): void => {
      db.prepare(
        `INSERT INTO cortex_triggers
         (trigger_id, autonomic_id, name, kind, enabled, config_json, matchers_json, flow_control_json, prompt_template, created_at, updated_at)
         VALUES (?, ?, ?, 'webhook', 1, ?, ?, '{}', '', ?, ?)`,
      ).run(id, AUTONOMIC, id, JSON.stringify(config), JSON.stringify({ logic: "and", conditions: [] }), now, now);
    };
    insert("legacy-bare", { webhookPath: "/api/triggers/webhook/legacy-bare" });
    insert("legacy-hdr", { webhook: { signatureHeader: "x-sig" } });
    insert("closed-explicit", { webhook: { allowUnsigned: false } });
    insert("hinted", { webhookSecretHint: "SOME_SECRET" });

    // Strict ingress: neither a ref nor an opt-in is a 401, never a silent accept.
    expect((await post("legacy-bare", "{}")).status).toBe(401);

    // A restart (the router is built again) marks only the true legacy rows.
    const restart = (): void => { app = triggersRouter(db, { db }, { onStimulus: (s) => { emitted.push(s); } }); };
    restart();
    const cfg = (id: string) =>
      JSON.parse((db.prepare("SELECT config_json FROM cortex_triggers WHERE trigger_id = ?").get(id) as { config_json: string }).config_json);
    expect(cfg("legacy-bare").webhook.allowUnsigned).toBe(true);
    expect(cfg("legacy-hdr").webhook).toEqual({ signatureHeader: "x-sig", allowUnsigned: true });
    expect(cfg("closed-explicit").webhook.allowUnsigned).toBe(false);
    expect(cfg("hinted").webhook).toBeUndefined();

    const res = await post("legacy-bare", "{}");
    expect(res.status).toBe(200);
    expect(firingReasons("legacy-bare")[0]).toContain("unsigned, accepted by opt-in");
    expect((await post("closed-explicit", "{}")).status).toBe(401);
    // Running it again does not reopen an explicit closed row.
    restart();
    expect(cfg("closed-explicit").webhook.allowUnsigned).toBe(false);
  });

  it("a PATCH that omits the signing fields keeps the generated secret; allowUnsigned:true drops it; false mints a new one", async () => {
    const { body } = await create();
    const id = body.trigger.id as string;
    const secret = body.signingSecret as string;
    const ref = body.trigger.config.webhook.secretRef as string;
    const payload = "{}";

    const renamed = await call(`/${id}`, { ...json({ name: "Renamed", config: { eventName: "x" } }), method: "PATCH" });
    const renamedBody = (await renamed.json()) as Record<string, any>;
    expect(renamed.status).toBe(200);
    expect(renamedBody.signingSecret).toBeUndefined();
    expect(renamedBody.trigger.config.webhook.secretRef).toBe(ref);
    expect((await post(id, payload, { "x-cortex-signature-256": sign(secret, payload) })).status).toBe(200);

    const open = await call(`/${id}`, { ...json({ config: { webhook: { allowUnsigned: true } } }), method: "PATCH" });
    const openBody = (await open.json()) as Record<string, any>;
    expect(openBody.trigger.config.webhook.secretRef).toBeUndefined();
    expect(store.getSecret(`trigger:${ref}`)).toBeUndefined();
    expect((await post(id, payload)).status).toBe(200);

    const closed = await call(`/${id}`, { ...json({ config: { webhook: { allowUnsigned: false } } }), method: "PATCH" });
    const closedBody = (await closed.json()) as Record<string, any>;
    const fresh = closedBody.signingSecret as string;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(secret);
    expect((await post(id, payload)).status).toBe(401);
    expect((await post(id, payload, { "x-cortex-signature-256": sign(fresh, payload) })).status).toBe(200);
  });

  it("the rotate route returns a new secret once and the old one stops working", async () => {
    const { body } = await create();
    const id = body.trigger.id as string;
    const oldSecret = body.signingSecret as string;
    const rotated = await call(`/${id}/webhook-secret`, { method: "POST" });
    expect(rotated.status).toBe(200);
    const rotatedBody = (await rotated.json()) as Record<string, any>;
    const next = rotatedBody.signingSecret as string;
    expect(next).not.toBe(oldSecret);
    expect(JSON.stringify(rotatedBody.trigger)).not.toContain(next);
    const payload = "{}";
    expect((await post(id, payload, { "x-cortex-signature-256": sign(oldSecret, payload) })).status).toBe(401);
    expect((await post(id, payload, { "x-cortex-signature-256": sign(next, payload) })).status).toBe(200);
  });

  it("a user-managed secretRef (preset style) is verified as before and is never generated over or deleted", async () => {
    store.putSecret("trigger:MY_HOOK_SECRET", "user-managed-secret-value");
    const { body } = await create({ webhook: { secretRef: "MY_HOOK_SECRET", signatureHeader: "x-sig" } });
    expect(body.signingSecret).toBeUndefined();
    const id = body.trigger.id as string;
    const payload = "{}";
    expect((await post(id, payload)).status).toBe(401);
    expect((await post(id, payload, { "x-sig": sign("user-managed-secret-value", payload) })).status).toBe(200);
    const rot = await call(`/${id}/webhook-secret`, { method: "POST" });
    expect(rot.status).toBe(400);
    await call(`/${id}`, { method: "DELETE" });
    expect(store.getSecret("trigger:MY_HOOK_SECRET")).toBe("user-managed-secret-value");
  });

  it("deleting a webhook Reflex removes its generated secret", async () => {
    const { body } = await create();
    const ref = body.trigger.config.webhook.secretRef as string;
    expect(store.getSecret(`trigger:${ref}`)).toBeTruthy();
    await call(`/${body.trigger.id}`, { method: "DELETE" });
    expect(store.getSecret(`trigger:${ref}`)).toBeUndefined();
  });

  it("without a key store the create fails closed: no row, never an unsigned webhook", async () => {
    installProviderKeyStore(null);
    const { res, body } = await create();
    expect(res.status).toBe(503);
    expect(body.code).toBe("secret-store-unavailable");
    expect((db.prepare("SELECT COUNT(*) AS n FROM cortex_triggers").get() as { n: number }).n).toBe(0);
  });

  it("the secret never reaches console output, firings or stimuli", async () => {
    const logged: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const capture = (...a: unknown[]): void => { logged.push(a.map(String).join(" ")); };
    console.log = capture; console.info = capture; console.warn = capture; console.error = capture;
    let secret = "";
    try {
      const { body } = await create();
      secret = body.signingSecret as string;
      const id = body.trigger.id as string;
      const payload = JSON.stringify({ type: "x" });
      await post(id, payload, { "x-cortex-signature-256": sign(secret, payload) });
      await post(id, payload, { "x-cortex-signature-256": "sha256=bad" });
      const dump = JSON.stringify([
        db.prepare("SELECT * FROM cortex_trigger_firings").all(),
        db.prepare("SELECT * FROM cortex_triggers").all(),
        emitted,
      ]);
      expect(dump).not.toContain(secret);
    } finally {
      console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error;
    }
    expect(secret).toBeTruthy();
    expect(logged.join("\n")).not.toContain(secret);
  });
});
