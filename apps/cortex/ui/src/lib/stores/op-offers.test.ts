// Run: bun run repo test apps/cortex/ui/src/lib/stores/op-offers.test.ts
import { describe, expect, test } from "bun:test";
import {
  CORTEX_OFFER_PROPOSED_TYPE,
  CORTEX_OFFER_UPDATED_TYPE,
  SETTLED_OFFERS_STORAGE_KEY,
  createOpOffersStore,
  formatOfferCreatedToast,
  formatOfferFields,
  isOfferVisible,
  offerAcceptLabel,
  parseOfferWsMessage,
  type CortexOpOfferWire,
  type OfferStorageLike,
} from "./op-offers.js";

function makeMemoryStorage(): OfferStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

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
  test("formatOfferFields and toast/label helpers format cleanly", () => {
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
    expect(formatOfferCreatedToast(sampleOffer)).toBe("Created Daily Digest");
    expect(
      formatOfferCreatedToast({
        ...sampleOffer,
        opId: "reflex.create",
        input: { autonomicId: "daily-digest", name: "Morning Check" },
      }),
    ).toBe("Created Morning Check");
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

  test("accept with edited payload and dismiss drop cards immediately and persist across reload", async () => {
    const storage = makeMemoryStorage();
    const sentBodies: Array<{ url: string; body: unknown }> = [];
    const serverOffers: CortexOpOfferWire[] = [
      sampleOffer,
      { ...sampleOffer, offerId: "offer_2", input: { id: "triage", name: "Triage" } },
      { ...sampleOffer, offerId: "offer_3", input: { id: "keep-pending", name: "Keep Pending" } },
    ];

    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      sentBodies.push({ url, body: parsedBody });
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: serverOffers }), { status: 200 });
      }
      if (url.endsWith("/offer_abc123/accept")) {
        const edited = (parsedBody as { input?: Record<string, unknown> })?.input ?? sampleOffer.input;
        const accepted: CortexOpOfferWire = { ...sampleOffer, input: edited, status: "accepted" };
        serverOffers[0] = accepted;
        return new Response(JSON.stringify({ ok: true, offer: accepted }), { status: 200 });
      }
      if (url.endsWith("/offer_2/dismiss")) {
        const dismissed: CortexOpOfferWire = { ...serverOffers[1]!, status: "dismissed" };
        serverOffers[1] = dismissed;
        return new Response(JSON.stringify({ ok: true, offer: dismissed }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const store = createOpOffersStore(fetchMock, { storage });
    await store.load("sess-1");
    expect(store.snapshot().offers.map((o) => o.offerId)).toEqual([
      "offer_abc123",
      "offer_2",
      "offer_3",
    ]);

    // Accept with edited payload -> sends { input } and drops card immediately
    const editedInput = { id: "daily-digest-v2", name: "Daily Digest v2", toolPosture: "edits-only" };
    const accepted = await store.accept("offer_abc123", editedInput);
    expect(accepted.ok).toBe(true);
    expect(store.snapshot().offers.map((o) => o.offerId)).toEqual(["offer_2", "offer_3"]);
    const acceptCall = sentBodies.find((c) => c.url.endsWith("/offer_abc123/accept"));
    expect(acceptCall?.body).toEqual({ input: editedInput });

    // Dismiss -> drops card immediately
    const dismissed = await store.dismiss("offer_2");
    expect(dismissed.ok).toBe(true);
    expect(store.snapshot().offers.map((o) => o.offerId)).toEqual(["offer_3"]);

    // LocalStorage persisted settled IDs
    const persisted = JSON.parse(storage.getItem(SETTLED_OFFERS_STORAGE_KEY) ?? "[]") as string[];
    expect(persisted).toContain("offer_abc123");
    expect(persisted).toContain("offer_2");

    // Simulate page reload with fresh store + same storage reconciling against GET /api/ops/offers
    const reloaded = createOpOffersStore(fetchMock, { storage });
    await reloaded.load("sess-1");
    expect(reloaded.snapshot().offers.map((o) => o.offerId)).toEqual(["offer_3"]);
    expect(isOfferVisible(sampleOffer, reloaded.snapshot().settledIds, "sess-1")).toBe(false);
    expect(isOfferVisible(serverOffers[2]!, reloaded.snapshot().settledIds, "sess-1")).toBe(true);
  });

  test("failed accept keeps card pending with inline error so user can edit and retry", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: [sampleOffer] }), { status: 200 });
      }
      if (url.endsWith("/accept")) {
        return new Response(
          JSON.stringify({
            error: "invalid_input",
            message: 'Bot ID "Bad ID" must be lowercase.',
            offer: { ...sampleOffer, status: "pending", error: 'Bot ID "Bad ID" must be lowercase.' },
          }),
          { status: 400 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const store = createOpOffersStore(fetchMock, { storage });
    await store.load("sess-1");
    const res = await store.accept("offer_abc123", { id: "Bad ID", name: "Daily Digest" });
    expect(res.ok).toBe(false);
    expect(store.snapshot().offers.length).toBe(1);
    expect(store.snapshot().offers[0]?.error).toContain("must be lowercase");
    expect(store.snapshot().settledIds).not.toContain("offer_abc123");
  });

  test("422 accept failure keeps the card pending, shows the error, then a retry succeeds", async () => {
    const storage = makeMemoryStorage();
    let attempts = 0;
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: [sampleOffer] }), { status: 200 });
      }
      if (url.endsWith("/accept")) {
        attempts += 1;
        if (attempts === 1) {
          // Op run failure: server answers 422 with the failed (still pending) offer.
          return new Response(
            JSON.stringify({
              error: "op-failed",
              message: "Bot already exists.",
              offer: { ...sampleOffer, error: "Bot already exists." },
            }),
            { status: 422 },
          );
        }
        if (attempts === 2) {
          // 422 without an offer body and a non-JSON payload.
          return new Response("Unprocessable", { status: 422 });
        }
        return new Response(
          JSON.stringify({ ok: true, offer: { ...sampleOffer, status: "accepted" } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const store = createOpOffersStore(fetchMock, { storage });
    await store.load("sess-1");

    const first = await store.accept("offer_abc123", { id: "daily-digest" });
    expect(first.ok).toBe(false);
    expect(store.snapshot().offers.map((o) => o.offerId)).toEqual(["offer_abc123"]);
    expect(store.snapshot().offers[0]?.error).toBe("Bot already exists.");
    expect(store.snapshot().offers[0]?.status).toBe("pending");
    expect(store.snapshot().settledIds).not.toContain("offer_abc123");
    expect(store.snapshot().busy).toEqual([]);

    const second = await store.accept("offer_abc123", { id: "daily-digest" });
    expect(second.ok).toBe(false);
    expect(store.snapshot().offers.length).toBe(1);
    expect(store.snapshot().offers[0]?.error).toBe("Request failed (422)");

    const third = await store.accept("offer_abc123", { id: "daily-digest-2" });
    expect(third.ok).toBe(true);
    expect(store.snapshot().offers).toEqual([]);
    expect(store.snapshot().settledIds).toContain("offer_abc123");
  });

  test("404/409 accept failure whose offer has no error field still surfaces the message", async () => {
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: [sampleOffer] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ error: "conflict", message: "Offer is being executed.", offer: sampleOffer }),
        { status: 409 },
      );
    };
    const store = createOpOffersStore(fetchMock, { storage: makeMemoryStorage() });
    await store.load("sess-1");
    const res = await store.accept("offer_abc123", { id: "x" });
    expect(res.ok).toBe(false);
    expect(store.snapshot().offers.length).toBe(1);
    expect(store.snapshot().offers[0]?.error).toBe("Offer is being executed.");
  });

  test("a network error on accept keeps the card with an inline error", async () => {
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes("/offers?sessionId=")) {
        return new Response(JSON.stringify({ offers: [sampleOffer] }), { status: 200 });
      }
      throw new Error("network down");
    };
    const store = createOpOffersStore(fetchMock, { storage: makeMemoryStorage() });
    await store.load("sess-1");
    const res = await store.accept("offer_abc123", { id: "x" });
    expect(res.ok).toBe(false);
    expect(store.snapshot().offers[0]?.error).toBe("network down");
  });
});
