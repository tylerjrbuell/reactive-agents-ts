// Run: bun run repo test packages/ui-core/tests/trust-approval.test.ts
import { describe, expect, test } from "bun:test";
import {
  approvalEffectLabelOf,
  approvalToneOf,
  batchApproveButtonLabel,
  extractFsGrantGlob,
  extractSafeShellGrantPrefix,
  isDestructiveOrRugPull,
  pauseReasonCalloutOf,
  suggestGrantOptionsForApproval,
} from "../src/cards/trust-approval.js";

describe("trust-approval headless rules", () => {
  test("classifies visual tones across read, write, destructive, and rug-pull", () => {
    expect(approvalToneOf({ toolName: "docs/search", pauseReasonKind: "mcp-untrusted-readonly-hint" })).toBe("calm");
    expect(approvalToneOf({ toolName: "docs/search", pauseReasonKind: "mcp-unannotated" })).toBe("calm");
    expect(approvalToneOf({ toolName: "file-write", effect: "write" })).toBe("warn");
    expect(approvalToneOf({ toolName: "shell-execute", pauseReasonKind: "shell-unknown-runner" })).toBe("warn");
    expect(approvalToneOf({ toolName: "shell-execute", effect: "destructive" })).toBe("danger");
    expect(approvalToneOf({ toolName: "docs/search", pauseReasonKind: "mcp-annotations-changed" })).toBe("danger");
  });

  test("produces accurate plain-English pauseReasonKind callouts", () => {
    expect(pauseReasonCalloutOf({ toolName: "docs/search", pauseReasonKind: "mcp-untrusted-readonly-hint" })).toContain(
      "marks this tool read-only",
    );
    expect(pauseReasonCalloutOf({ toolName: "docs/search", pauseReasonKind: "mcp-annotations-changed" })).toContain(
      "Tool annotations changed on docs/search",
    );
    expect(
      pauseReasonCalloutOf({
        toolName: "docs/search",
        pauseReasonKind: "grant-expired",
        callsUsed: 5,
        maxCalls: 5,
      }),
    ).toContain("used 5/5 calls");
    expect(approvalEffectLabelOf({ toolName: "shell-execute", effect: "destructive" })).toBe("Destructive");
    expect(
      approvalEffectLabelOf({ toolName: "docs/list_docs", pauseReasonKind: "mcp-untrusted-readonly-hint" }),
    ).toBe("Read-only hint");
  });

  test("pre-highlights Allow read-only tools on <server> for unannotated non-mutating MCP tools", () => {
    const opts = suggestGrantOptionsForApproval({
      toolName: "airbnb/airbnb_search",
      pauseReasonKind: "mcp-unannotated",
      effect: "unknown",
    });
    expect(opts[0]?.id).toBe("mcp-server-readonly");
    expect(opts[0]?.label).toBe("Allow read-only tools on airbnb");
    expect(opts[1]?.id).toBe("mcp-tool");
  });

  test("suggests context-smart grants for MCP, shell, filesystem, and custom tools while blocking destructive/rug-pull", () => {
    const mcpOpts = suggestGrantOptionsForApproval({
      toolName: "docs/search",
      pauseReasonKind: "mcp-untrusted-readonly-hint",
      effect: "unknown",
    });
    expect(mcpOpts.map((o) => o.target)).toEqual(["mcp:docs:search", "mcp:docs:*", "mcp:docs:*"]);
    expect(mcpOpts[0]?.effectCeiling).toBe("read");
    expect(mcpOpts[0]?.mcpTrustMode).toBe("trust-hints");
    expect(mcpOpts[1]?.mcpTrustMode).toBe("read-only-server");
    expect(mcpOpts[2]?.mcpTrustMode).toBe("trust-hints");

    const unannotatedMcpOpts = suggestGrantOptionsForApproval({
      toolName: "linear/create_issue",
      pauseReasonKind: "mcp-unannotated",
      effect: "unknown",
    });
    expect(unannotatedMcpOpts[0]?.target).toBe("mcp:linear:create_issue");
    expect(unannotatedMcpOpts[0]?.effectCeiling).toBe("write");

    const shellOpts = suggestGrantOptionsForApproval(
      { toolName: "shell-execute", args: { command: "bun test apps/cortex" }, effect: "write" },
      { hasWorkspace: true },
    );
    expect(shellOpts).toHaveLength(1);
    expect(shellOpts[0]?.target).toBe("shell:bun test");

    // Bare interpreter or shell chain never suggested
    expect(extractSafeShellGrantPrefix({ command: "bash -c 'rm -rf /'" })).toBeUndefined();
    expect(extractSafeShellGrantPrefix({ command: "bun test && rm -rf /" })).toBeUndefined();
    expect(extractSafeShellGrantPrefix({ command: "python3" })).toBeUndefined();

    const fsOpts = suggestGrantOptionsForApproval(
      { toolName: "file-write", args: { path: "src/app.ts" }, effect: "write" },
      { hasWorkspace: true },
    );
    expect(fsOpts[0]?.target).toBe("path:file-write:src/**");
    expect(extractFsGrantGlob({ path: "../etc/passwd" })).toBeUndefined();

    const customOpts = suggestGrantOptionsForApproval({ toolName: "custom-tool", effect: "write" });
    expect(customOpts[0]?.target).toBe("tool:custom-tool");

    // Destructive and rug-pull hide all broad options
    expect(
      suggestGrantOptionsForApproval({ toolName: "shell-execute", args: { command: "rm -rf /" }, effect: "destructive" }),
    ).toEqual([]);
    expect(
      suggestGrantOptionsForApproval({ toolName: "docs/search", pauseReasonKind: "mcp-annotations-changed" }),
    ).toEqual([]);
    expect(isDestructiveOrRugPull({ toolName: "docs/search", pauseReasonKind: "mcp-annotations-changed" })).toBe(true);
  });

  test("formats grouped batch approve button label accurately", () => {
    const batch = {
      batchId: "b1",
      iteration: 1,
      items: [
        { gateId: "g1", toolName: "docs/a", args: {} },
        { gateId: "g2", toolName: "docs/b", args: {} },
        { gateId: "g3", toolName: "docs/c", args: {} },
      ],
    };
    expect(batchApproveButtonLabel(undefined, 1)).toBe("Approve once");
    expect(batchApproveButtonLabel(batch, 3)).toBe("Approve all (3)");
    expect(batchApproveButtonLabel(batch, 2)).toBe("Approve 2 of 3");
    expect(batchApproveButtonLabel(batch, 0)).toBe("Deny all (3)");
  });
});
