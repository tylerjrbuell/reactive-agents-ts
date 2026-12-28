// Run: bun test packages/reasoning/tests/kernel/plan-posture-ask.test.ts --timeout 15000
//
// Seam pin for live plan-posture ask (`request_user_input` in plan posture) and
// `planFindingsLine` in `policy/run-posture.ts`.
import { describe, expect, it } from "bun:test";
import {
  PLAN_ASK_GUIDANCE,
  PLAN_POSTURE_TOOLS,
  planAskOn,
  planFindingsLine,
  planPostureSurface,
} from "../../src/kernel/policy/run-posture.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { ResolvedToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";

const ASK_SCHEMA: ToolSchema = {
  name: "request_user_input",
  description: "Ask the user a clarifying question.",
  parameters: [],
};

const TODO_SCHEMA: ToolSchema = {
  name: "todo",
  description: "Record plan steps.",
  parameters: [],
};

const WRITE_SCHEMA: ToolSchema = {
  name: "file-write",
  description: "Write a file.",
  parameters: [],
};

const BASE_SURFACE: ResolvedToolSurface = {
  universe: [TODO_SCHEMA, WRITE_SCHEMA],
  visible: [TODO_SCHEMA, WRITE_SCHEMA],
  callable: [TODO_SCHEMA, WRITE_SCHEMA],
  reasons: new Map([
    ["todo", "visible"],
    ["file-write", "visible"],
  ]),
};

describe("plan-posture ask (request_user_input)", () => {
  it("planAskOn is true only in plan posture with metaTools.userInteraction", () => {
    expect(planAskOn({ posture: "plan", metaTools: { userInteraction: true } })).toBe(true);
    expect(planAskOn({ posture: "plan", metaTools: { userInteraction: false } })).toBe(false);
    expect(planAskOn({ posture: "plan" })).toBe(false);
    expect(planAskOn({ metaTools: { userInteraction: true } })).toBe(false);
  });

  it("planPostureSurface adds request_user_input when userInteraction is wired, keeping non-plan tools withheld", () => {
    const withAsk = planPostureSurface(
      BASE_SURFACE,
      { posture: "plan", metaTools: { userInteraction: true } },
      ASK_SCHEMA,
    );
    expect(withAsk.visible.map((t) => t.name)).toEqual(["todo", "request_user_input"]);
    expect(withAsk.callable.map((t) => t.name)).toEqual(["todo", "request_user_input"]);
    expect(withAsk.universe.map((t) => t.name)).toContain("file-write");
    expect(withAsk.universe.map((t) => t.name)).toContain("request_user_input");
    expect(withAsk.reasons.get("request_user_input")).toBe("visible: plan posture may ask the user");
    expect(PLAN_ASK_GUIDANCE).toContain("request_user_input");
  });

  it("planPostureSurface omits request_user_input when userInteraction is not wired", () => {
    const withoutAsk = planPostureSurface(BASE_SURFACE, { posture: "plan" }, ASK_SCHEMA);
    expect(withoutAsk.visible.map((t) => t.name)).toEqual(["todo"]);
    expect(withoutAsk.callable.map((t) => t.name)).toEqual(["todo"]);
    for (const tool of withoutAsk.callable) {
      expect(PLAN_POSTURE_TOOLS.has(tool.name)).toBe(true);
    }
  });

  it("planFindingsLine renders planning findings on execute runs only", () => {
    const findings = [{ id: "f1", tool: "list_sites", summary: "site-a" }];
    expect(planFindingsLine({ planFindings: findings })).toBe("Findings from planning: list_sites: site-a.");
    expect(planFindingsLine({ posture: "plan", planFindings: findings })).toBeUndefined();
    expect(planFindingsLine({})).toBeUndefined();
  });
});
