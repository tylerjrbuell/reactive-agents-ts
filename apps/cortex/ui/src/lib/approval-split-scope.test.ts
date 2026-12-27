import { describe, expect, test } from "bun:test";
import { resolveApprovalGrantScope } from "./approval-split-scope.js";

describe("P1-1: resolveApprovalGrantScope (ApprovalSplitActions opt.defaultScope)", () => {
  test("uses opt.defaultScope ('global') when user has not overridden scope", () => {
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "global" },
        null,
        ["session", "workspace", "bot", "global"],
      ),
    ).toBe("global");
  });

  test("uses opt.defaultScope ('workspace') when workspace is available and no override is set", () => {
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "workspace" },
        null,
        ["session", "workspace", "global"],
      ),
    ).toBe("workspace");
  });

  test("falls back to 'session' when opt.defaultScope ('workspace') is unavailable", () => {
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "workspace" },
        null,
        ["session", "global"],
      ),
    ).toBe("session");
  });

  test("honors explicit user scopeOverride over opt.defaultScope", () => {
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "global" },
        "session",
        ["session", "workspace", "global"],
      ),
    ).toBe("session");
  });
});
