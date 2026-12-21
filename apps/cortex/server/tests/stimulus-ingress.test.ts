// Run: bun run repo test apps/cortex/server/tests/stimulus-ingress.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import {
  createTrigger,
  listTriggerFirings,
  listTriggers,
} from "../services/triggers.js";
import { triggersRouter } from "../api/triggers.js";
import { makeAutonomicsChatTools } from "../services/autonomics-chat-tools.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import {
  HttpDeltaPoller,
  readTriggerCursor,
} from "../services/stimulus/http-delta-poller.js";
import {
  OutboundSocketIngress,
  type SocketLike,
} from "../services/stimulus/outbound-socket-ingress.js";
import { LocalWatchIngress } from "../services/stimulus/local-watch-ingress.js";
import {
  TRIGGER_PRESETS,
  resolveTriggerPreset,
  type TriggerPresetId,
} from "../services/stimulus/presets.js";
import type { Stimulus } from "../services/stimulus/types.js";

function stubGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

function seedAutonomic(db: Database, id: string, name: string): void {
  const config = {
    provider: "ollama",
    model: "qwen3:4b",
    prompt: "Triage incoming stimulus",
    autonomic: {
      manifest: {
        schemaVersion: "1",
        id,
        name,
        autonomy: { defaultAction: "deny" },
      },
    },
  };
  createGatewayAgent(db, id, name, JSON.stringify(config), null, "gateway");
}

describe("Connector-Agnostic Stimulus Ingress Engines (Item 182)", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    seedAutonomic(db, "inbox-bot", "Inbox Bot");
  });

  afterEach(() => {
    db.close();
  });

  describe("HttpDeltaPoller (zero-token REST/GraphQL poller)", () => {
    it("handles 304 Not Modified with 0 firings and 0 tokens", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "inbox-bot",
          name: "GitHub Issues ETag",
          kind: "delta_poll",
          config: {
            deltaPoll: {
              url: "https://api.example.test/issues",
              method: "GET",
              etagHeader: "If-None-Match",
              itemsPath: "",
              itemIdPath: "id",
              updatedAtPath: "updated_at",
              intervalSec: 60,
            },
          },
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const seenHeaders: Array<string | null> = [];
      let call = 0;
      const fakeFetch = async (_url: string, init?: RequestInit): Promise<Response> => {
        call++;
        const hdrs = new Headers(init?.headers);
        seenHeaders.push(hdrs.get("if-none-match"));
        if (call === 1) {
          return new Response(
            JSON.stringify([{ id: "iss-1", updated_at: "2026-12-21T10:00:00Z", title: "First" }]),
            { status: 200, headers: { "content-type": "application/json", etag: 'W/"abc123"' } },
          );
        }
        return new Response(null, { status: 304, headers: { etag: 'W/"abc123"' } });
      };

      const poller = new HttpDeltaPoller(db, { fetchFn: fakeFetch });

      const first = await Effect.runPromise(poller.pollOnce(created.trigger));
      expect(first.ok).toBe(true);
      expect(first.notModified).toBe(false);
      expect(first.tokensUsed).toBe(0);
      expect(first.stimuli.length).toBe(1);
      expect(first.stimuli[0]!.itemId).toBe("iss-1");
      expect(first.stimuli[0]!.transport).toBe("delta_poll");

      const second = await Effect.runPromise(poller.pollOnce(created.trigger));
      expect(second.ok).toBe(true);
      expect(second.notModified).toBe(true);
      expect(second.tokensUsed).toBe(0);
      expect(second.stimuli.length).toBe(0);
      expect(seenHeaders[1]).toBe('W/"abc123"');
    });

    it("advances persisted cursor in SQLite, ignores unchanged items, and survives restart", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "inbox-bot",
          name: "Notion DB Delta",
          kind: "delta_poll",
          config: {
            deltaPoll: {
              url: "https://api.example.test/v1/databases/db1/query",
              method: "POST",
              itemsPath: "results",
              itemIdPath: "id",
              updatedAtPath: "last_edited_time",
              cursorPath: "last_edited_time",
              intervalSec: 60,
            },
          },
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      let phase = 1;
      const fakeFetch = async (): Promise<Response> => {
        if (phase === 1) {
          return new Response(
            JSON.stringify({
              results: [{ id: "page-1", last_edited_time: "2026-12-21T10:00:00Z", title: "Spec" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (phase === 2) {
          // Same item, unchanged timestamp -> 0 stimuli
          return new Response(
            JSON.stringify({
              results: [{ id: "page-1", last_edited_time: "2026-12-21T10:00:00Z", title: "Spec" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // New item appears -> only new item emitted
        return new Response(
          JSON.stringify({
            results: [
              { id: "page-1", last_edited_time: "2026-12-21T10:00:00Z", title: "Spec" },
              { id: "page-2", last_edited_time: "2026-12-21T10:05:00Z", title: "Notes" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const poller1 = new HttpDeltaPoller(db, { fetchFn: fakeFetch });
      const r1 = await Effect.runPromise(poller1.pollOnce(created.trigger));
      expect(r1.stimuli.length).toBe(1);
      expect(r1.stimuli[0]!.itemId).toBe("page-1");

      const cursorAfter1 = readTriggerCursor(db, created.trigger.id);
      expect(cursorAfter1?.cursor).toBe("2026-12-21T10:00:00Z");

      // Simulate restart: brand new HttpDeltaPoller instance on the same SQLite DB
      phase = 2;
      const poller2 = new HttpDeltaPoller(db, { fetchFn: fakeFetch });
      const r2 = await Effect.runPromise(poller2.pollOnce(created.trigger));
      expect(r2.stimuli.length).toBe(0);
      expect(r2.tokensUsed).toBe(0);

      phase = 3;
      const r3 = await Effect.runPromise(poller2.pollOnce(created.trigger));
      expect(r3.stimuli.length).toBe(1);
      expect(r3.stimuli[0]!.itemId).toBe("page-2");
      expect(readTriggerCursor(db, created.trigger.id)?.cursor).toBe("2026-12-21T10:05:00Z");
    });
  });

  describe("WebhookIngress (POST /api/triggers/webhook/:id)", () => {
    it("handles challenge handshake, rejects invalid HMAC with 401, and fires on valid HMAC", async () => {
      const secret = "whsec-canary-test-secret-8888";
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "inbox-bot",
          name: "Notion Signed Webhook",
          kind: "webhook",
          config: {
            webhook: {
              signatureHeader: "x-notion-signature",
              hmacAlgorithm: "sha256",
              secretRef: "NOTION_WEBHOOK_SECRET",
              challengeField: "verification_token",
              eventTypePath: "type",
            },
          },
          promptTemplate: "Handle {{event.name}} for page {{event.payload.entity.id}}",
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const emitted: Stimulus[] = [];
      const app = triggersRouter(db, { db }, {
        secretResolver: (ref) => (ref === "NOTION_WEBHOOK_SECRET" ? secret : undefined),
        onStimulus: (s) => { emitted.push(s); },
      });

      // 1) Challenge handshake (Notion verification_token) -> 200 echo, 0 firings
      const challengeRes = await app.handle(
        new Request(`http://localhost/api/triggers/webhook/${created.trigger.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ verification_token: "verify-xyz-123" }),
        }),
      );
      expect(challengeRes.status).toBe(200);
      const challengeBody = (await challengeRes.json()) as Record<string, unknown>;
      expect(challengeBody.verification_token).toBe("verify-xyz-123");
      expect(emitted.length).toBe(0);

      // 2) Invalid HMAC -> 401
      const eventBody = JSON.stringify({
        type: "page.content_updated",
        entity: { id: "page-42" },
      });
      const badRes = await app.handle(
        new Request(`http://localhost/api/triggers/webhook/${created.trigger.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-notion-signature": "sha256=deadbeef",
          },
          body: eventBody,
        }),
      );
      expect(badRes.status).toBe(401);
      expect(emitted.length).toBe(0);

      // 3) Valid HMAC -> 200, emits Stimulus, logs firing in cortex_trigger_firings
      const sig = crypto.createHmac("sha256", secret).update(eventBody).digest("hex");
      const okRes = await app.handle(
        new Request(`http://localhost/api/triggers/webhook/${created.trigger.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-notion-signature": `sha256=${sig}`,
          },
          body: eventBody,
        }),
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as Record<string, unknown>;
      expect(okJson.ok).toBe(true);
      expect(okJson.outcome).toBe("matched");
      expect(emitted.length).toBe(1);
      expect(emitted[0]!.eventName).toBe("page.content_updated");
      expect(emitted[0]!.transport).toBe("webhook");

      const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: created.trigger.id }));
      expect(firings.length).toBe(1);
      expect(firings[0]!.outcome).toBe("matched");
      expect(firings[0]!.simulated).toBe(false);
      expect(firings[0]!.renderedPrompt).toContain("page-42");
    });
  });

  describe("OutboundSocketIngress (generic outbound WSS/SSE listener)", () => {
    it("parses eventPath, sends ackTemplate, and reconnects cleanly", async () => {
      const sentFrames: string[] = [];
      const sockets: Array<{
        emitOpen: () => void;
        emitMessage: (data: string) => void;
        emitClose: () => void;
        closed: boolean;
      }> = [];

      const socketFactory = (_url: string): SocketLike => {
        let onopen: (() => void) | null = null;
        let onmessage: ((ev: { data: unknown }) => void) | null = null;
        let onclose: (() => void) | null = null;
        let onerror: ((ev: unknown) => void) | null = null;
        const ctrl = {
          closed: false,
          emitOpen: () => { onopen?.(); },
          emitMessage: (data: string) => { onmessage?.({ data }); },
          emitClose: () => { onclose?.(); },
        };
        sockets.push(ctrl);
        return {
          send: (data: string) => { sentFrames.push(data); },
          close: () => { ctrl.closed = true; },
          get onopen() { return onopen; },
          set onopen(fn: (() => void) | null) { onopen = fn; },
          get onmessage() { return onmessage; },
          set onmessage(fn: ((ev: { readonly data: unknown }) => void) | null) { onmessage = fn; },
          get onclose() { return onclose; },
          set onclose(fn: (() => void) | null) { onclose = fn; },
          get onerror() { return onerror; },
          set onerror(fn: ((ev: unknown) => void) | null) { onerror = fn; },
        };
      };

      const received: Stimulus[] = [];
      const ingress = new OutboundSocketIngress({
        triggerId: "slack-sock-1",
        autonomicId: "inbox-bot",
        config: {
          connectUrl: "wss://wss.example.test/link",
          ackTemplate: '{"envelope_id":"{{envelope_id}}"}',
          eventPath: "payload.event",
          eventTypePath: "payload.event.type",
          reconnectBaseMs: 15,
          reconnectMaxMs: 60,
        },
        onStimulus: (s) => { received.push(s); },
        socketFactory,
      });

      await ingress.start();
      expect(sockets.length).toBe(1);
      sockets[0]!.emitOpen();

      sockets[0]!.emitMessage(
        JSON.stringify({
          envelope_id: "env-77",
          payload: { event: { type: "app_mention", text: "deploy status?" } },
        }),
      );

      expect(sentFrames).toEqual(['{"envelope_id":"env-77"}']);
      expect(received.length).toBe(1);
      expect(received[0]!.transport).toBe("socket");
      expect(received[0]!.eventName).toBe("app_mention");
      expect(received[0]!.payload.text).toBe("deploy status?");

      // Simulate unexpected disconnect -> reconnects cleanly
      sockets[0]!.emitClose();
      await new Promise((r) => setTimeout(r, 40));
      expect(sockets.length).toBeGreaterThanOrEqual(2);

      ingress.stop();
      expect(sockets[sockets.length - 1]!.closed).toBe(true);
    });
  });

  describe("LocalWatchIngress (debounced local FS watcher)", () => {
    it("debounces rapid file changes into a single Stimulus", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cortex-watch-test-"));
      const received: Stimulus[] = [];
      const watcher = new LocalWatchIngress({
        triggerId: "watch-1",
        autonomicId: "inbox-bot",
        config: {
          paths: [dir],
          glob: "*.md",
          debounceMs: 40,
          eventName: "local.docs.changed",
        },
        onStimulus: (s) => { received.push(s); },
      });

      try {
        watcher.start();
        const filePath = join(dir, "notes.md");
        writeFileSync(filePath, "v1\n");
        writeFileSync(filePath, "v2\n");
        writeFileSync(filePath, "v3\n");
        // Non-matching extension should be ignored by glob "*.md"
        writeFileSync(join(dir, "ignore.txt"), "ignored\n");

        await new Promise((r) => setTimeout(r, 140));
        expect(received.length).toBe(1);
        expect(received[0]!.transport).toBe("local_watch");
        expect(received[0]!.eventName).toBe("local.docs.changed");
        expect(String(received[0]!.payload.filename)).toContain("notes.md");
      } finally {
        watcher.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("Declarative preset resolver", () => {
    it("resolves Notion, GitHub, Linear, Slack, and Local FS purely to generic transport configs", () => {
      const ids: TriggerPresetId[] = [
        "notion-delta-poll",
        "notion-webhook",
        "github-etag-poll",
        "linear-delta-poll",
        "slack-socket",
        "local-fs-watch",
      ];
      expect(TRIGGER_PRESETS.map((p) => p.id)).toEqual(ids);

      const notionPoll = resolveTriggerPreset("notion-delta-poll");
      expect(notionPoll.kind).toBe("delta_poll");
      expect(notionPoll.config.deltaPoll?.updatedAtPath).toBe("last_edited_time");
      expect(notionPoll.config.deltaPoll?.itemsPath).toBe("results");

      const notionHook = resolveTriggerPreset("notion-webhook");
      expect(notionHook.kind).toBe("webhook");
      expect(notionHook.config.webhook?.challengeField).toBe("verification_token");

      const ghPoll = resolveTriggerPreset("github-etag-poll");
      expect(ghPoll.kind).toBe("delta_poll");
      expect(ghPoll.config.deltaPoll?.etagHeader).toBe("If-None-Match");

      const linearPoll = resolveTriggerPreset("linear-delta-poll");
      expect(linearPoll.kind).toBe("delta_poll");
      expect(linearPoll.config.deltaPoll?.updatedAtPath).toBe("updatedAt");

      const slackSock = resolveTriggerPreset("slack-socket");
      expect(slackSock.kind).toBe("socket");
      expect(slackSock.config.socket?.handshakeUrl).toContain("apps.connections.open");
      expect(slackSock.config.socket?.ackTemplate).toContain("envelope_id");

      const localWatch = resolveTriggerPreset("local-fs-watch");
      expect(localWatch.kind).toBe("local_watch");
      expect(localWatch.config.localWatch?.debounceMs).toBeGreaterThan(0);
    });
  });

  describe("Canary secret non-leakage & flat schema check", () => {
    it("never leaks resolved canary secrets in API responses, poll results, or Chat tool outputs", async () => {
      const canary = "sk-canary-ultra-secret-99887766";
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "inbox-bot",
          name: "Canary Delta Poll",
          kind: "delta_poll",
          config: {
            deltaPoll: {
              url: "https://api.example.test/items",
              method: "GET",
              authSecretRef: "CANARY_API_KEY",
              headers: { Authorization: `Bearer ${canary}`, "X-Custom": "safe" },
              itemsPath: "items",
              itemIdPath: "id",
              updatedAtPath: "updated_at",
            },
          },
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // 1) REST GET /api/triggers must not contain canary secret
      const app = triggersRouter(db, { db }, {
        secretResolver: (ref) => (ref === "CANARY_API_KEY" ? canary : undefined),
        fetchFn: async () =>
          new Response(JSON.stringify({ items: [{ id: "1", updated_at: "2026-12-21T10:00:00Z", echo: canary }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });

      const listRes = await app.handle(new Request("http://localhost/api/triggers"));
      const listText = await listRes.text();
      expect(listText).not.toContain(canary);
      expect(listText).toContain("CANARY_API_KEY");

      // 2) Live poll endpoint must not leak canary even if upstream echoes it
      const pollRes = await app.handle(
        new Request(`http://localhost/api/triggers/${created.trigger.id}/poll`, { method: "POST" }),
      );
      expect(pollRes.status).toBe(200);
      const pollText = await pollRes.text();
      expect(pollText).not.toContain(canary);

      // 3) Chat tool outputs must not leak canary
      const tools = makeAutonomicsChatTools({ db, gateway: stubGateway(), inboxOpts: { db } });
      const listTool = tools.find((t) => t.definition.name === "list_triggers")!;
      const toolOut = String(await Effect.runPromise(listTool.handler({})));
      expect(toolOut).not.toContain(canary);
    });

    it("keeps all cortex-orchestration scaffolding tools strictly flat with explicit enum hints", () => {
      const tools = makeAutonomicsChatTools({ db, gateway: stubGateway(), inboxOpts: { db } });
      const upsert = tools.find((t) => t.definition.name === "upsert_trigger")!;
      expect(upsert).toBeDefined();
      for (const tool of tools) {
        for (const p of tool.definition.parameters) {
          expect(p.type).not.toBe("object");
        }
      }
      const kindParam = upsert.definition.parameters.find((p) => p.name === "kind");
      expect(kindParam?.enum).toContain("delta_poll");
      expect(kindParam?.enum).toContain("socket");
      expect(kindParam?.enum).toContain("local_watch");

      const presetParam = upsert.definition.parameters.find((p) => p.name === "presetId");
      expect(presetParam?.enum).toContain("notion-delta-poll");
      expect(presetParam?.enum).toContain("github-etag-poll");
      expect(presetParam?.enum).toContain("slack-socket");
    });
  });
});
