// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/OpOfferCard.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  applyDraftFieldChange,
  buildOfferEditorLayout,
  buildOfferSubmitInput,
  cloneOfferDraft,
} from "../../op-offer-editor.js";
import type { CortexOpOfferWire } from "../../stores/op-offers.js";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "OpOfferCard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

const sampleBotOffer: CortexOpOfferWire = {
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
    toolPosture: "read-only",
    soul: "Summarize unread updates concisely every morning.",
    enabled: true,
    maxIterations: 8,
  },
  createdAt: 1700000000000,
  status: "pending",
};

const sampleReflexOffer: CortexOpOfferWire = {
  offerId: "offer_reflex_1",
  opId: "reflex.create",
  kind: "reflex",
  title: "Create Reflex Trigger",
  summary: "Create a new trigger (Morning Check)",
  effect: "write",
  input: {
    autonomicId: "daily-digest",
    name: "Morning Check",
    kind: "schedule",
    enabled: true,
    config: {
      cron: "0 9 * * *",
    },
  },
  createdAt: 1700000000000,
  status: "pending",
};

describe("OpOfferCard", () => {
  test("renders inline editable controls (text, textarea, select, checkbox, number) with sentence-case labels", async () => {
    const html = markup(await renderComponent(file, { offer: sampleBotOffer }));
    expect(html).toContain('data-testid="op-offer-card"');
    expect(html).toContain('data-status="pending"');
    expect(html).toContain("Offer · ");
    expect(html).toContain("autonomic.create");
    expect(html).toContain("Create Cortex Bot");

    // Text inputs
    expect(html).toContain('data-testid="op-offer-input-id"');
    expect(html).toContain('value="daily-digest"');
    expect(html).toContain('data-testid="op-offer-input-name"');
    expect(html).toContain('value="Daily Digest"');

    // Multiline textarea for soul
    expect(html).toContain("<textarea");
    expect(html).toContain('data-testid="op-offer-input-soul"');
    expect(html).toContain("Summarize unread updates concisely every morning.");

    // Kit Select dropdowns for provider & toolPosture (no native <select>)
    expect(html).not.toContain("<select");
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('data-testid="op-offer-input-toolPosture"');
    expect(html).toContain('data-testid="op-offer-input-provider"');
    expect(html).toContain("Read-only");
    expect(html).toContain("Anthropic");

    // Checkbox for boolean & number input for maxIterations
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('data-testid="op-offer-input-enabled"');
    expect(html).toContain('type="number"');
    expect(html).toContain('data-testid="op-offer-input-maxIterations"');

    expect(html).toContain('data-testid="op-offer-accept-btn"');
    expect(html).toContain('data-testid="op-offer-dismiss-btn"');
    expect(html).toContain("Create");
    expect(html).toContain("Dismiss");
  });

  test("renders nested config fields cleanly inside Trigger config group for reflex.create", async () => {
    const html = markup(await renderComponent(file, { offer: sampleReflexOffer }));
    expect(html).toContain('data-testid="op-offer-group-config"');
    expect(html).toContain("Trigger config");
    expect(html).toContain('data-testid="op-offer-input-kind"');
    expect(html).toContain('data-testid="op-offer-input-config.cron"');
    expect(html).toContain('value="0 9 * * *"');
    expect(html).toContain('data-testid="op-offer-input-config.intervalSeconds"');
  });

  test("op-offer-editor switches reflex kind cleanly and prunes stale nested config keys on submit", () => {
    const draft = cloneOfferDraft(sampleReflexOffer.input);
    const switched = applyDraftFieldChange(draft, "reflex.create", ["kind"], "event");
    const layout = buildOfferEditorLayout(switched, "reflex.create");
    const configGroup = layout.groups.find((g) => g.key === "config");
    expect(configGroup?.label).toBe("Trigger config");
    expect(configGroup?.fields.some((f) => f.id === "config.eventName")).toBe(true);
    expect(configGroup?.fields.some((f) => f.id === "config.cron")).toBe(false);

    const edited = applyDraftFieldChange(
      switched,
      "reflex.create",
      ["config", "eventName"],
      "run.completed",
    );
    const submitPayload = buildOfferSubmitInput(edited);
    expect(submitPayload.kind).toBe("event");
    expect(submitPayload.config).toEqual({ eventName: "run.completed" });
  });

  test("renders accepted, dismissed, busy, and error states cleanly", async () => {
    const accepted = markup(
      await renderComponent(file, { offer: { ...sampleBotOffer, status: "accepted" } }),
    );
    expect(accepted).toContain('data-status="accepted"');
    expect(accepted).toContain("Created");
    expect(accepted).not.toContain('data-testid="op-offer-accept-btn"');

    const dismissed = markup(
      await renderComponent(file, { offer: { ...sampleBotOffer, status: "dismissed" } }),
    );
    expect(dismissed).toContain('data-status="dismissed"');
    expect(dismissed).toContain("Dismissed");
    expect(dismissed).not.toContain('data-testid="op-offer-dismiss-btn"');

    const busy = markup(await renderComponent(file, { offer: sampleBotOffer, busy: true }));
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain("Creating…");

    const errored = markup(
      await renderComponent(file, {
        offer: { ...sampleBotOffer, error: "Bot ID already exists." },
      }),
    );
    expect(errored).toContain('role="alert"');
    expect(errored).toContain("Bot ID already exists.");
    expect(errored).toContain("Retry");
    expect(errored).toContain('data-status="pending"');
    expect(errored).toContain('data-testid="op-offer-dismiss-btn"');
    // Fields stay editable after a failed accept.
    const idInput = /<input[^>]*data-testid="op-offer-input-id"[^>]*>/.exec(errored)?.[0] ?? "";
    expect(idInput).not.toBe("");
    expect(idInput).not.toContain("disabled");
  });
});
