import { describe, expect, it } from "bun:test";
import {
  DEFAULT_EVENT_CATALOG,
  DEFAULT_TRIGGER_PRESETS,
  formatTriggerSpec,
  type TriggerRecord,
} from "./triggers.js";
import {
  applyPresetToDraft,
  buildTriggerPayload,
  createTriggerDraft,
  findOrphanEventWarning,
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

  it("webhook signing: allowUnsigned round-trips both ways and is always sent explicitly", () => {
    const base = { defaultAutonomicId: "inbox-bot", firstAutonomicId: "inbox-bot", catalog: DEFAULT_EVENT_CATALOG };
    const fresh = createTriggerDraft({ editing: null, ...base });
    fresh.kind = "webhook";
    fresh.name = "Hook";
    expect(fresh.webhookAllowUnsigned).toBe(false);
    expect(buildTriggerPayload(fresh).config?.webhook?.allowUnsigned).toBe(false);

    fresh.webhookAllowUnsigned = true;
    const sent = buildTriggerPayload(fresh);
    expect(sent.config?.webhook?.allowUnsigned).toBe(true);
    expect(sent.config?.webhook?.secretRef).toBeUndefined();

    const editing = {
      id: "wh-1", autonomicId: "inbox-bot", name: "Hook", kind: "webhook", enabled: true,
      config: { webhook: { allowUnsigned: true } }, matchers: { logic: "and", conditions: [] }, flowControl: {}, promptTemplate: "",
    } as unknown as Parameters<typeof createTriggerDraft>[0]["editing"];
    expect(createTriggerDraft({ editing, ...base }).webhookAllowUnsigned).toBe(true);
  });

  it("webhook signing: a Cortex-generated secretRef is hidden from the draft and not re-sent; a user's own is kept", () => {
    const base = { defaultAutonomicId: "inbox-bot", firstAutonomicId: "inbox-bot", catalog: DEFAULT_EVENT_CATALOG };
    const mk = (secretRef: string) =>
      ({
        id: "wh-1", autonomicId: "inbox-bot", name: "Hook", kind: "webhook", enabled: true,
        config: { webhook: { secretRef, allowUnsigned: false } }, matchers: { logic: "and", conditions: [] }, flowControl: {}, promptTemplate: "",
      }) as unknown as Parameters<typeof createTriggerDraft>[0]["editing"];
    const generated = createTriggerDraft({ editing: mk("webhook-wh-1"), ...base });
    expect(generated.webhookSecretRef).toBe("");
    expect(buildTriggerPayload(generated).config?.webhook?.secretRef).toBeUndefined();
    const own = createTriggerDraft({ editing: mk("MY_SECRET"), ...base });
    expect(buildTriggerPayload(own).config?.webhook?.secretRef).toBe("MY_SECRET");
  });

  it("webhook signing: choosing both an own secret and unsigned is refused", () => {
    const draft = createTriggerDraft({ editing: null, defaultAutonomicId: "inbox-bot", firstAutonomicId: "inbox-bot", catalog: DEFAULT_EVENT_CATALOG });
    draft.kind = "webhook";
    draft.name = "Hook";
    draft.webhookSecretRef = "MY_SECRET";
    draft.webhookAllowUnsigned = true;
    expect(validateTriggerDraft(draft)).toContain("Choose one");
    draft.webhookAllowUnsigned = false;
    expect(validateTriggerDraft(draft)).toBeNull();
  });

  it("requires a signed timestamp on new signed webhooks but never on third-party presets", () => {
    const fresh = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    fresh.kind = "webhook";
    fresh.webhookSecretRef = "HOOK_SECRET";
    expect(buildTriggerPayload(fresh).config?.webhook?.requireTimestamp).toBe(true);
    fresh.webhookRequireTimestamp = false;
    expect(buildTriggerPayload(fresh).config?.webhook?.requireTimestamp).toBeUndefined();

    const notion = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    applyPresetToDraft(notion, DEFAULT_TRIGGER_PRESETS.find((p) => p.id === "notion-webhook")!, DEFAULT_TRIGGER_PRESETS);
    expect(buildTriggerPayload(notion).config?.webhook?.requireTimestamp).toBeUndefined();
  });

  it("requires a signed timestamp on a Cortex-generated secret (no own secretRef) but never on unsigned opt-in", () => {
    const fresh = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "inbox-bot",
      firstAutonomicId: "inbox-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    fresh.kind = "webhook";
    expect(fresh.webhookSecretRef).toBe("");
    expect(buildTriggerPayload(fresh).config?.webhook?.requireTimestamp).toBe(true);
    fresh.webhookAllowUnsigned = true;
    expect(buildTriggerPayload(fresh).config?.webhook?.requireTimestamp).toBeUndefined();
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

  it("round-trips composable correlate, emit fan-out, debounce, and all/any/not matchers", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "review-bot",
      firstAutonomicId: "review-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    draft.name = "PR Ready + CI Green";
    draft.kind = "event";
    draft.eventName = "";
    draft.correlateEnabled = true;
    draft.correlateMode = "sequence";
    draft.correlateEventsText = "repo.pr.ready, ci.green";
    draft.correlateWindowSeconds = "180";
    draft.correlateJoinKeyPath = "sha";
    draft.emitEventName = "merge.candidate";
    draft.emitStopAfterEmit = true;
    draft.debounceSeconds = "15";
    draft.matcherLogic = "not";
    draft.conditions = [
      { field: "path", op: "glob", valueText: "docs/**" },
      { field: "score", op: "gte", valueText: "90" },
    ];

    expect(validateTriggerDraft(draft)).toBeNull();
    const payload = buildTriggerPayload(draft);
    expect(payload.config?.correlate).toEqual({
      mode: "sequence",
      events: ["repo.pr.ready", "ci.green"],
      windowSeconds: 180,
      joinKeyPath: "sha",
    });
    expect(payload.config?.emit).toEqual({
      eventName: "merge.candidate",
      stopAfterEmit: true,
    });
    expect(payload.flowControl?.debounceSeconds).toBe(15);
    expect(payload.matchers).toEqual({
      logic: "not",
      conditions: [
        { field: "path", op: "glob", value: "docs/**" },
        { field: "score", op: "gte", value: 90 },
      ],
    });

    // Hydrate back from saved TriggerRecord
    const saved: TriggerRecord = {
      id: "pr-ready-ci",
      autonomicId: payload.autonomicId,
      name: payload.name,
      kind: payload.kind,
      enabled: true,
      config: payload.config ?? {},
      matchers: payload.matchers ?? { logic: "and", conditions: [] },
      flowControl: payload.flowControl ?? {},
      promptTemplate: payload.promptTemplate ?? "",
      firedCount: 0,
      suppressedCount: 0,
      lastFiredAt: null,
      lastOutcome: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const hydrated = createTriggerDraft({
      editing: saved,
      defaultAutonomicId: "review-bot",
      firstAutonomicId: "review-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    expect(hydrated.correlateEnabled).toBe(true);
    expect(hydrated.correlateMode).toBe("sequence");
    expect(hydrated.correlateEventsText).toBe("repo.pr.ready, ci.green");
    expect(hydrated.correlateWindowSeconds).toBe("180");
    expect(hydrated.correlateJoinKeyPath).toBe("sha");
    expect(hydrated.emitEventName).toBe("merge.candidate");
    expect(hydrated.emitStopAfterEmit).toBe(true);
    expect(hydrated.debounceSeconds).toBe("15");
    expect(hydrated.matcherLogic).toBe("not");
  });

  it("applies GitHub Ready PRs recipe including default matchers and dedupe key", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "review-bot",
      firstAutonomicId: "review-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    const recipe = DEFAULT_TRIGGER_PRESETS.find((p) => p.id === "github-pr-poll")!;
    applyPresetToDraft(draft, recipe, DEFAULT_TRIGGER_PRESETS);

    expect(draft.kind).toBe("delta_poll");
    expect(draft.matcherLogic).toBe("all");
    expect(draft.conditions).toHaveLength(1);
    expect(draft.conditions[0]?.field).toBe("draft");
    expect(draft.dedupeKeyTemplate).toContain("pr-");
  });

  it("warns on orphan event listeners and clears warning when a runtime, catalog, or reflex emitter matches", () => {
    const emitterTrigger: TriggerRecord = {
      id: "pr-poller",
      autonomicId: "ci-bot",
      name: "PR Poller",
      kind: "delta_poll",
      enabled: true,
      config: {
        emit: { eventName: "acme.deploy.ready" },
      },
      matchers: { logic: "and", conditions: [] },
      flowControl: {},
      promptTemplate: "",
      firedCount: 0,
      suppressedCount: 0,
      lastFiredAt: null,
      lastOutcome: null,
      createdAt: 1,
      updatedAt: 1,
    };

    // Orphan custom event -> warns
    const warn = findOrphanEventWarning({
      eventName: "custom.never.emitted",
      existingTriggers: [emitterTrigger],
      catalog: DEFAULT_EVENT_CATALOG,
    });
    expect(warn).not.toBeNull();
    expect(warn).toContain("custom.never.emitted");

    // Matched by another reflex's config.emit -> no warning
    expect(
      findOrphanEventWarning({
        eventName: "acme.deploy.*",
        existingTriggers: [emitterTrigger],
        catalog: DEFAULT_EVENT_CATALOG,
      }),
    ).toBeNull();

    // Matched by built-in runtime prefix (run.*) -> no warning
    expect(
      findOrphanEventWarning({
        eventName: "run.failed",
        existingTriggers: [],
        catalog: DEFAULT_EVENT_CATALOG,
      }),
    ).toBeNull();
  });
});
