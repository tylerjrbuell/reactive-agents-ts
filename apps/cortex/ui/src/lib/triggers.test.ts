import { describe, expect, it } from "bun:test";
import {
  DEFAULT_EVENT_CATALOG,
  filterEventCatalog,
  formatTriggerSpec,
  previewPromptTemplate,
  triggerOutcomeLabel,
  triggerOutcomeTone,
} from "./triggers.js";

describe("triggers UI helpers", () => {
  it("formats trigger specs across all 5 trigger kinds", () => {
    expect(formatTriggerSpec({ kind: "schedule", config: { cron: "*/15 * * * *" } })).toBe("Every 15 minutes");
    expect(formatTriggerSpec({ kind: "event", config: { eventName: "github.pr.opened" } })).toBe("github.pr.opened");
    expect(formatTriggerSpec({ kind: "webhook", config: { webhookPath: "/api/webhooks/triggers/t1" } })).toBe("/api/webhooks/triggers/t1");
    expect(formatTriggerSpec({ kind: "condition", config: { conditionMetric: "spend_usd", conditionThreshold: 5 } })).toBe("spend_usd >= 5");
    expect(formatTriggerSpec({ kind: "manual", config: {} })).toBe("On demand");
  });

  it("filters the Event Catalog by event name, category, or description", () => {
    expect(filterEventCatalog(DEFAULT_EVENT_CATALOG, "").length).toBe(DEFAULT_EVENT_CATALOG.length);
    const gh = filterEventCatalog(DEFAULT_EVENT_CATALOG, "github");
    expect(gh.map((e) => e.name)).toContain("github.pr.opened");
    expect(gh.map((e) => e.name)).toContain("github.ci.failed");
    const gate = filterEventCatalog(DEFAULT_EVENT_CATALOG, "approval");
    expect(gate.map((e) => e.name)).toEqual(["gate.waiting"]);
  });

  it("previews prompt templates with live variable interpolation", () => {
    const out = previewPromptTemplate(
      "Review {{event.name}} #{{event.payload.pull_request.number}} via {{trigger.name}} ({{now}})",
      {
        eventName: "github.pr.opened",
        payload: { pull_request: { number: 464 } },
        triggerName: "PR Watcher",
        nowIso: "2026-12-20T18:00:00.000Z",
      },
    );
    expect(out).toBe("Review github.pr.opened #464 via PR Watcher (2026-12-20T18:00:00.000Z)");

    const shorthand = previewPromptTemplate(
      "Review PR #{{event.pull_request.number}} ({{event.action}}) on {{event.name}}",
      {
        eventName: "github.pr.opened",
        payload: { action: "opened", pull_request: { number: 464 } },
        triggerName: "PR Watcher",
      },
    );
    expect(shorthand).toBe("Review PR #464 (opened) on github.pr.opened");
  });

  it("maps trigger outcomes to semantic tones and labels", () => {
    expect(triggerOutcomeTone("matched")).toBe("ok");
    expect(triggerOutcomeTone("cooldown")).toBe("warn");
    expect(triggerOutcomeTone("disabled")).toBe("neutral");
    expect(triggerOutcomeLabel("rate_limited")).toBe("Rate limited");
  });
});
