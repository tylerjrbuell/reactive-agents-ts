import { describe, expect, test } from "bun:test";
import { renderTriggerPromptTemplate } from "../services/triggers-eval.js";

const ctx = (payload: Record<string, unknown>) => ({
  eventName: "pr.ready",
  payload,
  trigger: { id: "t1", name: "T", kind: "event" as const, autonomicId: "bot" },
  nowIso: "2026-12-23T00:00:00.000Z",
});

describe("renderTriggerPromptTemplate {{event.payload}}", () => {
  test("serializes the whole payload object as JSON, never [object Object]", () => {
    const payload = { id: "x1", labels: ["a", "b"], repo: { name: "r" } };
    const out = renderTriggerPromptTemplate("Handle {{event.payload}} now", ctx(payload));
    expect(out.rendered).toBe(`Handle ${JSON.stringify(payload)} now`);
    expect(out.rendered).not.toContain("[object Object]");
    expect(out.unresolved).toEqual([]);
  });

  test("an empty payload renders {} and is not unresolved", () => {
    const out = renderTriggerPromptTemplate("{{ event.payload }}", ctx({}));
    expect(out.rendered).toBe("{}");
    expect(out.unresolved).toEqual([]);
  });

  test("nested object paths still serialize and scalar paths stay plain", () => {
    const out = renderTriggerPromptTemplate(
      "{{event.payload.repo}} / {{event.payload.id}}",
      ctx({ id: "x1", repo: { name: "r" } }),
    );
    expect(out.rendered).toBe(`{"name":"r"} / x1`);
  });
});
