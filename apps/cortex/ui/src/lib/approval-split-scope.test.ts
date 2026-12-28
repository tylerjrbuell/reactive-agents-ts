import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatGrantOptionDetail,
  resolveApprovalGrantScope,
} from "./approval-split-scope.js";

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

  test("locks exactCommandFallback options strictly to 'session' regardless of override", () => {
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "session", exactCommandFallback: true },
        "workspace",
        ["session", "workspace", "global"],
      ),
    ).toBe("session");
    expect(
      resolveApprovalGrantScope(
        { defaultScope: "workspace", exactCommandFallback: true },
        "global",
        ["session", "workspace", "global"],
      ),
    ).toBe("session");
  });
});

describe("formatGrantOptionDetail", () => {
  test("formats mcp-tool across scopes and TTLs", () => {
    const opt = { id: "mcp-tool", detail: "Allow tool", target: "mcp:docs:search_docs" };
    expect(formatGrantOptionDetail(opt, "session", "30m")).toBe("Allow search_docs for this session (30m)");
    expect(formatGrantOptionDetail(opt, "workspace", "24h")).toBe("Allow search_docs in this workspace (24h)");
    expect(formatGrantOptionDetail(opt, "global", "always")).toBe("Allow search_docs globally (forever)");
  });

  test("formats mcp-server-readonly across scopes and TTLs", () => {
    const opt = { id: "mcp-server-readonly", detail: "Skip prompts", target: "mcp:docs:*" };
    expect(formatGrantOptionDetail(opt, "session", "30m")).toBe(
      "Skip prompts for read-only calls on docs for this session (30m)",
    );
    expect(formatGrantOptionDetail(opt, "workspace", "24h")).toBe(
      "Skip prompts for read-only calls on docs in this workspace (24h)",
    );
    expect(formatGrantOptionDetail(opt, "global", "always")).toBe(
      "Skip prompts for read-only calls on docs globally (forever)",
    );
  });

  test("formats mcp-trust-hints across scopes and TTLs", () => {
    const opt = { id: "mcp-trust-hints", detail: "Trust hints", target: "mcp:docs:*" };
    expect(formatGrantOptionDetail(opt, "session", "30m")).toBe(
      "Trust read-only hints on docs for this session (30m)",
    );
    expect(formatGrantOptionDetail(opt, "workspace", "24h")).toBe(
      "Trust read-only hints on docs in this workspace (24h)",
    );
    expect(formatGrantOptionDetail(opt, "global", "always")).toBe(
      "Trust read-only hints on docs globally (forever)",
    );
  });
});

describe("ApprovalSplitActions scope pill sync", () => {
  const src = readFileSync(join(import.meta.dir, "components/ApprovalSplitActions.svelte"), "utf8");

  test("exposes data-testid on each scope pill button", () => {
    expect(src).toContain('data-testid="scope-pill-{s.value}"');
  });

  test("syncs every option subtitle and pickOption with the active scope pill", () => {
    expect(src).toContain("const activeScope = $derived(");
    expect(src).toContain("resolveApprovalGrantScope(opt, activeScope, availableScopeValues)");
    expect(src).not.toContain("resolveApprovalGrantScope(opt, scopeOverride, availableScopeValues)");
  });
});
