import { describe, expect, it } from "bun:test";
import {
  DEFAULT_EVENT_CATALOG,
  DEFAULT_TRIGGER_PRESETS,
  formatTriggerSpec,
} from "./triggers.js";
import {
  applyPresetToDraft,
  buildTriggerPayload,
  createTriggerDraft,
  validateTriggerDraft,
} from "./trigger-builder-draft.js";

describe("trigger-builder-draft (declarative presets & generic transports)", () => {
  it("applies Notion Delta Poll preset cleanly into a valid delta_poll payload", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    const notion = DEFAULT_TRIGGER_PRESETS.find((p) => p.id === "notion-delta-poll")!;
    applyPresetToDraft(draft, notion, DEFAULT_TRIGGER_PRESETS);

    expect(draft.kind).toBe("delta_poll");
    expect(draft.pollUpdatedAtPath).toBe("last_edited_time");
    expect(validateTriggerDraft(draft)).toBeNull();

    const payload = buildTriggerPayload(draft);
    expect(payload.kind).toBe("delta_poll");
    expect(payload.config?.deltaPoll?.itemsPath).toBe("results");
    expect(payload.config?.deltaPoll?.authSecretRef).toBe("NOTION_TOKEN");
    expect(formatTriggerSpec({ kind: "delta_poll", config: payload.config ?? {} })).toContain("60s");
  });

  it("applies Notion Webhook preset with verification_token challenge field", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    const hook = DEFAULT_TRIGGER_PRESETS.find((p) => p.id === "notion-webhook")!;
    applyPresetToDraft(draft, hook, DEFAULT_TRIGGER_PRESETS);

    expect(draft.kind).toBe("webhook");
    expect(validateTriggerDraft(draft)).toBeNull();

    const payload = buildTriggerPayload(draft);
    expect(payload.config?.webhook?.challengeField).toBe("verification_token");
    expect(payload.config?.webhook?.signatureHeader).toBe("x-notion-signature");
  });

  it("validates required transport fields for delta_poll, socket, and local_watch", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    draft.name = "My Poller";
    draft.kind = "delta_poll";
    draft.pollUrl = "";
    expect(validateTriggerDraft(draft)).toContain("URL");

    draft.kind = "socket";
    draft.socketConnectUrl = "";
    draft.socketHandshakeUrl = "";
    expect(validateTriggerDraft(draft)).toContain("Socket");

    draft.kind = "local_watch";
    draft.watchPathsText = " , ";
    expect(validateTriggerDraft(draft)).toContain("path");
  });
});
