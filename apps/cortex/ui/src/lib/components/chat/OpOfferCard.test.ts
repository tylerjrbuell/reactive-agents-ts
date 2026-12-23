// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/OpOfferCard.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { CortexOpOfferWire } from "../../stores/op-offers.js";

const file = join(import.meta.dir, "OpOfferCard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

const sampleOffer: CortexOpOfferWire = {
  offerId: "offer_test_1",
  opId: "autonomic.create",
  kind: "autonomic",
  title: "Create Cortex Bot",
  summary: "Create a new Cortex bot (Daily Digest)",
  effect: "write",
  input: {
    id: "daily-digest",
    name: "Daily Digest",
    provider: "anthropic",
  },
  createdAt: 1700000000000,
  status: "pending",
};

describe("OpOfferCard", () => {
  test("renders pending offer with OFFER badge, validated preview fields, and Create/Dismiss buttons", async () => {
    const html = markup(await renderComponent(file, { offer: sampleOffer }));
    expect(html).toContain('data-testid="op-offer-card"');
    expect(html).toContain('data-status="pending"');
    expect(html).toContain("OFFER · autonomic.create");
    expect(html).toContain("Create Cortex Bot");
    expect(html).toContain("daily-digest");
    expect(html).toContain("Daily Digest");
    expect(html).toContain('data-testid="op-offer-accept-btn"');
    expect(html).toContain('data-testid="op-offer-dismiss-btn"');
    expect(html).toContain("Create");
    expect(html).toContain("Dismiss");
  });

  test("renders accepted, dismissed, busy, and error states cleanly", async () => {
    const accepted = markup(
      await renderComponent(file, { offer: { ...sampleOffer, status: "accepted" } }),
    );
    expect(accepted).toContain('data-status="accepted"');
    expect(accepted).toContain("Created");
    expect(accepted).not.toContain('data-testid="op-offer-accept-btn"');

    const dismissed = markup(
      await renderComponent(file, { offer: { ...sampleOffer, status: "dismissed" } }),
    );
    expect(dismissed).toContain('data-status="dismissed"');
    expect(dismissed).toContain("Dismissed");
    expect(dismissed).not.toContain('data-testid="op-offer-dismiss-btn"');

    const busy = markup(await renderComponent(file, { offer: sampleOffer, busy: true }));
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain("Creating…");

    const errored = markup(
      await renderComponent(file, {
        offer: { ...sampleOffer, error: "Bot ID already exists." },
      }),
    );
    expect(errored).toContain('role="alert"');
    expect(errored).toContain("Bot ID already exists.");
    expect(errored).toContain("Retry");
  });
});
