// Run: bun run repo test apps/cortex/ui/src/lib/stores/op-offers.test.ts
import { describe, expect, test } from "bun:test";
import {
  CORTEX_OFFER_PROPOSED_TYPE,
  CORTEX_OFFER_UPDATED_TYPE,
  createOpOffersStore,
  formatOfferFields,
  offerAcceptLabel,
  parseOfferWsMessage,
  type CortexOpOfferWire,
} from "./op-offers.js";

const sampleOffer: CortexOpOfferWire = {
  offerId: "offer_abc123",
  opId: "autonomic.create",
  kind: "autonomic",
  title: "Create Cortex Bot",
  summary: "Create a new Cortex bot (Daily Digest)",
  effect: "write",
  input: {
    id: "daily-digest",
    name: "Daily Digest",
    enabled: true,
    maxIterations: 8,
  },
  sessionId: "sess-1",
  createdAt: 1700000000000,
  status: "pending",
};

describe("op-offers store & helpers", () => {
  test("formatOfferFields formats primitive, boolean, and nested fields cleanly", () => {
    const rows = formatOfferFields({
      id: "daily-digest",
      name: "Daily Digest",
      enabled: true,
      maxIterations: 8,
      emptyVal: "",
    });
    expect(rows.map((r) => r.key)).toEqual(["id", "name", "enabled", "maxIterations"]);
    expect(rows.find((r) => r.key === "enabled")?.value).toBe("Yes");
    expect(rows.find((r) => r.key === "maxIterations")?.label).toBe("Max iterations");
    expect(offerAcceptLabel("autonomic.create")).toBe("Create");
    expect(offerAcceptLabel("settings.update")).toBe("Apply");
    expect(offerAcceptLabel("runs.start")).toBe("Run");
  });

  test("parseOfferWsMessage extracts valid cortex.offer.* frames and ignores others", () => {
    expect(
      parseOfferWsMessage({ type: CORTEX_OFFER_PROPOSED_TYPE, payload: { offer: sampleOffer } })?.offerId,
    ).toBe("offer_abc123");
    expect(
      parseOfferWsMessage({
        type: CORTEX_OFFER_UPDATED_TYPE,
        payload: { offer: { ...sampleOffer, status: "accepted" } },
      })?.status,
    ).toBe("accepted");
    expect(parseOfferWsMessage({ type: "cortex.resource.changed", payload: {} })).toBeNull();
  });

  test("load, upsert, accept, and dismiss update store state cleanly", async () => {
    const calls: string[] = [];
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: [sampleOffer] }), { status: 200 });
      }
      if (url.endsWith("/accept")) {
        return new Response(
          JSON.stringify({ ok: true, offer: { ...sampleOffer, status: "accepted" } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/dismiss")) {
        return new Response(
          JSON.stringify({ ok: true, offer: { ...sampleOffer, status: "dismissed" } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const store = createOpOffersStore(fetchMock);
    await store.load("sess-1");
    expect(store.snapshot().offers.length).toBe(1);

    const accepted = await store.accept("offer_abc123");
    expect(accepted.ok).toBe(true);
    expect(store.snapshot().offers[0]?.status).toBe("accepted");

    store.upsert({ ...sampleOffer, offerId: "offer_2", status: "pending" });
    expect(store.snapshot().offers.length).toBe(2);

    const dismissed = await store.dismiss("offer_2");
    expect(dismissed.ok).toBe(true);
    expect(calls.some((c) => c.includes("/offer_abc123/accept"))).toBe(true);
    expect(calls.some((c) => c.includes("/offer_2/dismiss"))).toBe(true);
  });
});
