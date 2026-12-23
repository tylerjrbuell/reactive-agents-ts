// Run: bun run repo test apps/cortex/server/tests/cortex-op-offers.test.ts
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveToolEffect } from "@reactive-agents/tools";
import { startCortexServer, type StartedCortexServer } from "../index.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import {
  CORTEX_OFFER_PROPOSED_TYPE,
  CORTEX_OFFER_UPDATED_TYPE,
  createCortexOpOfferStore,
  type CortexOfferEvent,
} from "../ops/offer-store.js";
import { getCortexOp, listCortexOps } from "../ops/registry.js";
import { cortexSkillFile } from "../services/cortex-chat-extensions.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const servers: StartedCortexServer[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop();
  while (cleanups.length > 0) cleanups.pop()?.();
});
afterAll(() => rmTmpDirs());

async function startServer() {
  const dataDir = tmpDir("offer-data");
  const server = await startCortexServer({
    port: 0,
    openBrowser: false,
    dataDir,
    keysDir: tmpDir("offer-keys"),
  });
  servers.push(server);
  const base = `http://${server.hostname}:${server.port}`;
  const userToken = readFileSync(join(dataDir, "token"), "utf8").trim();
  const post = (path: string, body: unknown, bearer?: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const get = (path: string, bearer?: string) =>
    fetch(`${base}${path}`, {
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    });
  return { server, base, userToken, post, get };
}

describe("Wave 3.4c — CortexOp Offer Cards", () => {
  it("marks creation/config ops offerable and keeps SKILL.md strictly brace-free", () => {
    const offerableIds = listCortexOps({ offerableOnly: true }).map((op) => op.id);
    for (const id of [
      "autonomic.create",
      "autonomic.update",
      "reflex.create",
      "reflex.update",
      "reflex.toggle",
      "worker.spawn",
      "team.update",
      "mcp.toggle",
      "skills.setMode",
      "lab.save",
      "eval.run",
      "settings.update",
      "settings.setBudget",
      "runs.start",
    ]) {
      expect(offerableIds).toContain(id);
      expect(getCortexOp(id)?.offerable).toBe(true);
    }
    expect(getCortexOp("runs.list")?.offerable).toBeUndefined();
    expect(getCortexOp("autonomic.delete")?.offerable).toBeUndefined();

    const skillText = readFileSync(cortexSkillFile(), "utf8");
    expect(skillText).toContain("--offer");
    expect(skillText).toContain("offer: true");
    expect(skillText).not.toContain("{");
    expect(skillText).not.toContain("}");
  });

  it("POST /api/ops/autonomic.create?offer=true succeeds on read-only token without mutating DB, validates schema, and accept creates the bot", async () => {
    const { server, userToken, post, get } = await startServer();
    const { token: readOnlyToken } = server.runTokens.mint({ runId: "run-ro-1", posture: "read-only" });

    // GET /api/ops?offer=true exposes offerable ops even to read-only token
    const catalogRes = await get("/api/ops?offer=true", readOnlyToken);
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as { ops: Array<{ id: string; offerable: boolean }> };
    expect(catalog.ops.find((o) => o.id === "autonomic.create")?.offerable).toBe(true);

    // Malformed payload is rejected with 400 before creating any offer
    const badRes = await post("/api/ops/autonomic.create?offer=true", { description: "missing id and name" }, readOnlyToken);
    expect(badRes.status).toBe(400);
    const offersAfterBad = (await (await get("/api/ops/offers", userToken)).json()) as { offers: unknown[] };
    expect(offersAfterBad.offers.length).toBe(0);

    // Non-offerable read op returns 400 not_offerable
    const nonOfferRes = await post("/api/ops/runs.list?offer=true", {}, readOnlyToken);
    expect(nonOfferRes.status).toBe(400);
    expect(((await nonOfferRes.json()) as { error: string }).error).toBe("not_offerable");

    // Valid offer succeeds on read-only token and does NOT create the bot yet
    const offerRes = await post(
      "/api/ops/autonomic.create?offer=true",
      { id: "daily-digest", name: "Daily Digest", description: "Summarizes morning inbox" },
      readOnlyToken,
    );
    expect(offerRes.status).toBe(200);
    const offerBody = (await offerRes.json()) as {
      offered: boolean;
      offerId: string;
      opId: string;
      offer: { status: string; kind: string };
    };
    expect(offerBody.offered).toBe(true);
    expect(offerBody.opId).toBe("autonomic.create");
    expect(offerBody.offer.status).toBe("pending");
    expect(offerBody.offer.kind).toBe("autonomic");

    // DB still has zero bots
    const listBefore = (await (await post("/api/ops/autonomic.list", {}, readOnlyToken)).json()) as { bots: unknown[] };
    expect(listBefore.bots.length).toBe(0);

    // Run token cannot accept its own offer (403 operator_required); no token is 401
    expect((await post(`/api/ops/offers/${offerBody.offerId}/accept`, {}, readOnlyToken)).status).toBe(403);
    expect((await post(`/api/ops/offers/${offerBody.offerId}/accept`, {})).status).toBe(401);

    // Operator accepts -> bot is created and offer transitions to accepted
    const acceptRes = await post(`/api/ops/offers/${offerBody.offerId}/accept`, {}, userToken);
    expect(acceptRes.status).toBe(200);
    const accepted = (await acceptRes.json()) as { ok: boolean; offer: { status: string } };
    expect(accepted.ok).toBe(true);
    expect(accepted.offer.status).toBe("accepted");

    const listAfter = (await (await post("/api/ops/autonomic.list", {}, readOnlyToken)).json()) as {
      bots: Array<{ id: string; name: string }>;
    };
    expect(listAfter.bots.some((b) => b.id === "daily-digest")).toBe(true);

    // Re-accepting returns 409 conflict
    expect((await post(`/api/ops/offers/${offerBody.offerId}/accept`, {}, userToken)).status).toBe(409);
  });

  it("POST /api/ops/reflex.create supports body { offer: true, input } on read-only token and dismiss leaves DB untouched", async () => {
    const { server, userToken, post } = await startServer();
    const { token: readOnlyToken } = server.runTokens.mint({ runId: "run-ro-2", posture: "read-only" });

    // Create a bot first so reflex.create has a valid target if accepted
    await post("/api/ops/autonomic.create", { id: "watcher", name: "Watcher" }, userToken);

    const offerRes = await post(
      "/api/ops/reflex.create",
      {
        offer: true,
        sessionId: "sess-123",
        input: {
          autonomicId: "watcher",
          name: "Morning Check",
          kind: "schedule",
          schedule: "0 9 * * *",
        },
      },
      readOnlyToken,
    );
    expect(offerRes.status).toBe(200);
    const body = (await offerRes.json()) as { offered: boolean; offerId: string; opId: string };
    expect(body.offered).toBe(true);
    expect(body.opId).toBe("reflex.create");

    // Dismiss via operator token -> status becomes dismissed, trigger not created
    const dismissRes = await post(`/api/ops/offers/${body.offerId}/dismiss`, {}, userToken);
    expect(dismissRes.status).toBe(200);
    expect(((await dismissRes.json()) as { offer: { status: string } }).offer.status).toBe("dismissed");

    const triggersRes = (await (await post("/api/ops/reflex.list", { autonomicId: "watcher" }, userToken)).json()) as {
      triggers: unknown[];
    };
    expect(triggersRes.triggers.length).toBe(0);
  });

  it("in-chat cortex tool with offer: true resolves effectOf === 'read' and emits a session Offer Card", async () => {
    const events: CortexOfferEvent[] = [];
    const offerStore = createCortexOpOfferStore({ onEvent: (ev) => events.push(ev) });
    const fixture = makeTestCortexOpDeps({ offerStore });
    cleanups.push(fixture.close);

    const tool = makeCortexChatTool(fixture.deps, { posture: "read-only", sessionId: "chat-sess-1" });

    // Per-call effectOf is "read" when offer: true on an offerable op, and "write" without offer
    expect(resolveToolEffect(tool.definition, { op: "autonomic.create", offer: true })).toBe("read");
    expect(resolveToolEffect(tool.definition, { op: "autonomic.create" })).toBe("write");
    expect(resolveToolEffect(tool.definition, { op: "autonomic.delete", offer: true })).toBe("destructive");

    // Calling with offer: true succeeds even under read-only posture
    const result = (await Effect.runPromise(
      tool.handler({
        op: "autonomic.create",
        offer: true,
        input: { id: "triage-bot", name: "Triage Bot" },
      }),
    )) as { offered: boolean; offerId: string; opId: string; message: string };
    expect(result.offered).toBe(true);
    expect(result.opId).toBe("autonomic.create");
    expect(result.message).toContain("Offered creation card");

    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe(CORTEX_OFFER_PROPOSED_TYPE);
    expect(events[0]?.offer.sessionId).toBe("chat-sess-1");

    // Accepting the store offer executes and emits updated event
    const accepted = await offerStore.accept(result.offerId, fixture.deps);
    expect(accepted.ok).toBe(true);
    expect(events.some((e) => e.type === CORTEX_OFFER_UPDATED_TYPE && e.offer.status === "accepted")).toBe(true);

    // Invalid input fails with ToolExecutionError
    const badErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "autonomic.create", offer: true, input: {} })),
    );
    expect(badErr._tag).toBe("ToolExecutionError");

    // Non-offerable op fails with ToolExecutionError
    const nonOfferErr = await Effect.runPromise(
      Effect.flip(tool.handler({ op: "runs.list", offer: true, input: {} })),
    );
    expect(nonOfferErr._tag).toBe("ToolExecutionError");
    expect(nonOfferErr.message).toContain("not offerable");
  });
});
