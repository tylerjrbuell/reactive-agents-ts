// Run: bun run --cwd apps/cortex/ui test src/lib/components/CortexApprovalCard.test.ts
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";
import type { Component } from "svelte";
import type { ApprovalRequest } from "@reactive-agents/ui-core";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { default: CortexApprovalCard } = await import("./CortexApprovalCard.svelte");
const { default: TrustRulesPanel } = await import("./settings/TrustRulesPanel.svelte");

const htmlOf = <P extends object>(c: Component<P>, props: NoInfer<P>): string =>
  render(c, { props }).body.replace(/<!--[^]*?-->/g, "");
const noop = () => {};

describe("CortexApprovalCard (Wave B)", () => {
  test("renders calm rail, accurate pauseReasonKind callout, 3-action footer, and split toggle for MCP read-only hint", () => {
    const approval: ApprovalRequest = {
      runId: "r1",
      gateId: "g1",
      toolName: "reactive-agents-docs/search_docs",
      args: { query: "trust grants" },
      effect: "read",
      pauseReasonKind: "mcp-untrusted-readonly-hint",
    };
    const out = htmlOf(CortexApprovalCard, {
      approval,
      onApprove: noop,
      onDeny: noop,
      onStopTurn: noop,
    });
    expect(out).toContain('data-tone="calm"');
    expect(out).toContain("reactive-agents-docs/");
    expect(out).toContain("search_docs");
    expect(out).toContain("marks this tool read-only");
    expect(out).toContain("Approve once");
    expect(out).toContain('data-testid="approval-split-toggle"');
    expect(out).toContain('data-action="deny"');
    expect(out).toContain('data-action="stop-turn"');
    expect(out).toContain("Manage trust rules");
    expect(out).not.toContain('data-action="dismiss"');
    expect(out).not.toContain("Deny and stop");
  });

  test("renders red destructive rail and hides broad split menu on destructive calls", () => {
    const approval: ApprovalRequest = {
      runId: "r2",
      gateId: "g2",
      toolName: "shell-execute",
      args: { command: "rm -rf /tmp/demo" },
      effect: "destructive",
      pauseReasonKind: "destructive",
    };
    const out = htmlOf(CortexApprovalCard, {
      approval,
      onApprove: noop,
      onDeny: noop,
      onStopTurn: noop,
    });
    expect(out).toContain('data-tone="danger"');
    expect(out).toContain("Destructive");
    expect(out).toContain("rm -rf /tmp/demo");
    expect(out).not.toContain('data-testid="approval-split-toggle"');
  });

  test("renders rug-pull alert, expired grant + 1-click Renew, judge rationale, and child-origin attribution", () => {
    const rugPull = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r3",
        gateId: "g3",
        toolName: "docs/fetch",
        args: {},
        pauseReasonKind: "mcp-annotations-changed",
        subAgent: "researcher",
        judgeRationale: "External side-effect metadata changed since last grant.",
      },
      onApprove: noop,
      onDeny: noop,
      onInspectSubAgent: noop,
    });
    expect(rugPull).toContain('data-testid="approval-rug-pull-badge"');
    expect(rugPull).toContain('data-testid="approval-judge-rationale"');
    expect(rugPull).toContain('data-testid="approval-sub-agent"');
    expect(rugPull).toContain('data-testid="approval-subagent-drill"');
    expect(rugPull).not.toContain('data-testid="approval-split-toggle"');

    const expired = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r4",
        gateId: "g4",
        toolName: "docs/search",
        args: { query: "test" },
        pauseReasonKind: "grant-expired",
        expiredGrantId: "gr-1",
        callsUsed: 5,
        maxCalls: 5,
      },
      onApprove: noop,
      onDeny: noop,
    });
    expect(expired).toContain('data-testid="approval-expired-badge"');
    expect(expired).toContain("5/5 calls");
    expect(expired).toContain('data-testid="approval-renew-grant"');
  });

  test("renders grouped batch checklist with per-call toggles and Approve all (N)", () => {
    const out = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r5",
        gateId: "g1",
        toolName: "docs/search",
        args: { query: "one" },
        pauseReasonKind: "mcp-unannotated",
        batch: {
          batchId: "b1",
          iteration: 2,
          items: [
            { gateId: "g1", toolName: "docs/search", args: { query: "one" } },
            { gateId: "g2", toolName: "docs/get_doc", args: { id: "a" } },
            { gateId: "g3", toolName: "docs/list_docs", args: {} },
            { gateId: "g4", toolName: "docs/get_example", args: { id: "b" } },
            { gateId: "g5", toolName: "docs/get_skill", args: { id: "c" } },
          ],
        },
      },
      onApprove: noop,
      onDeny: noop,
      onStopTurn: noop,
    });
    expect(out).toContain('data-testid="approval-batch-list"');
    expect(out).toContain("5 parallel calls waiting");
    expect(out).toContain("Approve all (5)");
    expect(out).toContain('data-testid="batch-item-toggle-g1"');
    expect(out).toContain('data-testid="batch-item-toggle-g5"');
  });

  test("renders split caret for compound non-lethal shell commands and hides it for Safe Floor chains", () => {
    const screenshotCmd =
      'bun run repo outline packages/reasoning/src/kernel/loop/run-pass.ts && bun run repo find "iteration budget exhaustion abstention" --code && git status --short';
    const compoundOut = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-compound",
        gateId: "g-compound",
        toolName: "shell-execute",
        args: { command: screenshotCmd },
        effect: "unknown",
        pauseReasonKind: "shell-unknown-runner",
      },
      scopeContext: { sessionId: "s1", workspaceRoot: "/repo" },
      onApprove: noop,
      onDeny: noop,
      onStopTurn: noop,
    });
    expect(compoundOut).toContain('data-testid="approval-split-toggle"');
    expect(compoundOut).toContain("Approve once");

    // Server-provided suggestedGrants: [] keeps Approve-once only
    const serverEmpty = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-sf-server",
        gateId: "g-sf-server",
        toolName: "shell-execute",
        args: { command: "bun run repo status" },
        effect: "unknown",
        suggestedGrants: [],
      },
      onApprove: noop,
      onDeny: noop,
    });
    expect(serverEmpty).not.toContain('data-testid="approval-split-toggle"');

    // Safe Floor compound chains hide split toggle (Approve once only)
    for (const cmd of [
      "bun run repo status && rm -rf /",
      'git status && bash -c "echo hi"',
      "bun run repo status && cat .env",
    ]) {
      const safeFloorOut = htmlOf(CortexApprovalCard, {
        approval: {
          runId: "r-sf",
          gateId: "g-sf",
          toolName: "shell-execute",
          args: { command: cmd },
          effect: "unknown",
        },
        scopeContext: { sessionId: "s1", workspaceRoot: "/repo" },
        onApprove: noop,
        onDeny: noop,
      });
      expect(safeFloorOut).not.toContain('data-testid="approval-split-toggle"');
    }
  });

  test("renders compact outside-workspace approve-once-only note only when outside-workspace write omits split menu", () => {
    const outsideWithReason = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-out-1",
        gateId: "g-out-1",
        toolName: "file-write",
        args: { path: "/tmp/outside-notes.txt", content: "hi" },
        effect: "destructive",
        pauseReasonKind: "destructive",
        reason: 'Path "/tmp/outside-notes.txt" escapes workspace root "/repo/app" (Safe Floor).',
        suggestedGrants: [],
      },
      scopeContext: { sessionId: "s1", workspaceRoot: "/repo/app" },
      onApprove: noop,
      onDeny: noop,
      onStopTurn: noop,
    });
    expect(outsideWithReason).not.toContain('data-testid="approval-split-toggle"');
    expect(outsideWithReason).toContain('data-testid="approval-outside-workspace-note"');
    expect(outsideWithReason).toContain("Outside workspace — approve once only");

    const outsideByPath = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-out-2",
        gateId: "g-out-2",
        toolName: "file-write",
        args: { path: "/etc/hosts", content: "x" },
        effect: "write",
        pauseReasonKind: "write",
        suggestedGrants: [],
      },
      scopeContext: { sessionId: "s1", workspaceRoot: "/repo/app" },
      onApprove: noop,
      onDeny: noop,
    });
    expect(outsideByPath).not.toContain('data-testid="approval-split-toggle"');
    expect(outsideByPath).toContain('data-testid="approval-outside-workspace-note"');

    // Negative 1: normal in-workspace write has split menu -> no outside-workspace note
    const insideWrite = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-in-1",
        gateId: "g-in-1",
        toolName: "file-write",
        args: { path: "src/app.ts", content: "export {};" },
        effect: "write",
        pauseReasonKind: "write",
      },
      scopeContext: { sessionId: "s1", workspaceRoot: "/repo/app" },
      onApprove: noop,
      onDeny: noop,
    });
    expect(insideWrite).toContain('data-testid="approval-split-toggle"');
    expect(insideWrite).not.toContain('data-testid="approval-outside-workspace-note"');

    // Negative 2: destructive rm -rf without outside-workspace write reason -> no outside-workspace note
    const destructiveRm = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-rm-1",
        gateId: "g-rm-1",
        toolName: "shell-execute",
        args: { command: "rm -rf /tmp/demo" },
        effect: "destructive",
        pauseReasonKind: "destructive",
      },
      scopeContext: { sessionId: "s1", workspaceRoot: "/repo/app" },
      onApprove: noop,
      onDeny: noop,
    });
    expect(destructiveRm).not.toContain('data-testid="approval-split-toggle"');
    expect(destructiveRm).not.toContain('data-testid="approval-outside-workspace-note"');
  });
});

describe("TrustRulesPanel (Settings > Trust Rules)", () => {
  test("renders grouped grants, workspace badges, usage meters, revoke actions, and suggestions", () => {
    const out = htmlOf(TrustRulesPanel, {
      skipLoad: true,
      initialGrants: [
        {
          id: "gr-ws",
          scope: "workspace",
          scopeOwnerId: "/repo/app",
          workspaceRoot: "/repo/app",
          target: "shell:bun test",
          effectCeiling: "write",
          createdAt: Date.now() - 5000,
          expiresAt: Date.now() + 3_600_000,
          callsUsed: 2,
          maxCalls: 10,
          costUsed: 0,
          reason: "Test runner",
        },
        {
          id: "gr-global",
          scope: "global",
          scopeOwnerId: "global",
          target: "mcp:docs:*",
          effectCeiling: "read",
          createdAt: Date.now() - 5000,
          callsUsed: 4,
          costUsed: 0,
        },
      ],
      initialSuggestions: [
        {
          target: "mcp:github:list_prs",
          suggestedScope: "workspace",
          toolName: "github/list_prs",
          count: 7,
          reason: "Used 7 times in recent runs",
          effectCeiling: "read",
        },
      ],
    });
    expect(out).toContain('data-testid="trust-group-workspace"');
    expect(out).toContain('data-testid="trust-group-global"');
    expect(out).toContain("shell:bun test");
    expect(out).toContain("/repo/app");
    expect(out).toContain("2/10 calls");
    expect(out).toContain('data-testid="trust-suggestions"');
    expect(out).toContain("mcp:github:list_prs");
  });

  test("shows a Session only badge and Revoke on ephemeral workspace trust next to a persistent one", () => {
    const base = { target: "tool:workspace-trust", createdAt: Date.now() - 1000, callsUsed: 0, costUsed: 0 };
    const out = htmlOf(TrustRulesPanel, {
      skipLoad: true,
      initialGrants: [
        { ...base, id: "gr-eph", scope: "session", scopeOwnerId: "chat-1", workspaceRoot: "/home/alice", ephemeral: true },
        { ...base, id: "gr-persist", scope: "workspace", scopeOwnerId: "workspace", workspaceRoot: "/repo/app" },
      ],
    });
    expect(out).toContain('data-testid="session-only-badge-gr-eph"');
    expect(out).not.toContain('data-testid="session-only-badge-gr-persist"');
    expect(out).toContain('data-testid="workspace-trust-revoke-gr-eph"');
    expect(out).toContain("Session only");
  });
});
