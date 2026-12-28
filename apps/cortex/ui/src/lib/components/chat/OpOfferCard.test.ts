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

  test("flattens single-level patch wrapper for settings.update, renders theme as segmented pills, avoids fieldset/legend strike-through, and styles Dismiss as secondary button", async () => {
    const settingsOffer: CortexOpOfferWire = {
      offerId: "offer_settings_theme_1",
      opId: "settings.update",
      kind: "settings",
      title: "Update Cortex Settings",
      summary: "Update Cortex preference: theme",
      effect: "write",
      input: {
        patch: {
          theme: "dark",
        },
      },
      createdAt: 1700000000000,
      status: "pending",
    };

    // Pure layout flattens patch into topFields while preserving submit path ["patch", "theme"]
    const layout = buildOfferEditorLayout(cloneOfferDraft(settingsOffer.input), "settings.update");
    expect(layout.groups.length).toBe(0);
    expect(layout.topFields.length).toBe(1);
    expect(layout.topFields[0]?.path).toEqual(["patch", "theme"]);
    expect(layout.topFields[0]?.control).toBe("segmented");
    expect(layout.topFields[0]?.options?.map((o) => o.value)).toEqual(["dark", "light", "system"]);

    // Updating the flattened field preserves nested patch payload on submit
    const updated = applyDraftFieldChange(
      cloneOfferDraft(settingsOffer.input),
      "settings.update",
      ["patch", "theme"],
      "light",
    );
    expect(buildOfferSubmitInput(updated)).toEqual({ patch: { theme: "light" } });

    const html = markup(await renderComponent(file, { offer: settingsOffer }));
    expect(html).not.toContain("<fieldset");
    expect(html).not.toContain("<legend");
    expect(html).not.toContain('data-testid="op-offer-group-patch"');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-testid="op-offer-input-patch.theme"');
    expect(html).toContain('data-testid="op-offer-option-patch.theme-dark"');
    expect(html).toContain('data-testid="op-offer-option-patch.theme-light"');
    expect(html).toContain('data-testid="op-offer-option-patch.theme-system"');
    expect(html).toContain('aria-pressed="true"');

    // Primary button uses check icon and Apply label; Dismiss uses default (secondary bordered) variant
    expect(html).toContain('data-icon="check"');
    expect(html).toContain("Apply");
    const dismissBtn = /<button[^>]*data-testid="op-offer-dismiss-btn"[^>]*>/.exec(html)?.[0] ?? "";
    expect(dismissBtn).toContain('data-variant="default"');

    // Settled and busy states for Apply use Applied / Applying…
    const appliedHtml = markup(
      await renderComponent(file, { offer: { ...settingsOffer, status: "accepted" } }),
    );
    expect(appliedHtml).toContain("Applied");
    const applyingHtml = markup(
      await renderComponent(file, { offer: settingsOffer, busy: true }),
    );
    expect(applyingHtml).toContain("Applying…");

    // Nested groups (e.g. reflex.create Trigger config) also avoid <fieldset>/<legend> strike-through
    const reflexHtml = markup(await renderComponent(file, { offer: sampleReflexOffer }));
    expect(reflexHtml).not.toContain("<fieldset");
    expect(reflexHtml).not.toContain("<legend");
    expect(reflexHtml).toContain('role="group"');
    expect(reflexHtml).toContain('data-testid="op-offer-group-config"');
  });

  test("maps known preference and budget enum fields to segmented pills or kit Select dropdowns", () => {
    const prefsLayout = buildOfferEditorLayout(
      {
        patch: {
          theme: "dark",
          motion: "reduce",
          notificationLevel: "failures",
          voiceMicMode: "push-to-talk",
          defaultToolPosture: "auto",
          defaultProvider: "ollama",
        },
      },
      "settings.update",
    );
    expect(prefsLayout.groups.length).toBe(0);
    const byId = new Map(prefsLayout.topFields.map((f) => [f.id, f]));
    expect(byId.get("patch.theme")?.control).toBe("segmented");
    expect(byId.get("patch.motion")?.control).toBe("segmented");
    expect(byId.get("patch.notificationLevel")?.control).toBe("select");
    expect(byId.get("patch.voiceMicMode")?.control).toBe("select");
    expect(byId.get("patch.defaultToolPosture")?.control).toBe("select");
    expect(byId.get("patch.defaultProvider")?.control).toBe("select");

    const budgetLayout = buildOfferEditorLayout(
      { scope: "global", period: "day", limitUsd: 10 },
      "settings.setBudget",
    );
    const budgetById = new Map(budgetLayout.topFields.map((f) => [f.id, f]));
    expect(budgetById.get("scope")?.control).toBe("select");
    expect(budgetById.get("period")?.control).toBe("select");
    expect(budgetById.get("limitUsd")?.control).toBe("number");
  });
});
