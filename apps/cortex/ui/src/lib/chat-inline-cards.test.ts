// Run: bun run repo test apps/cortex/ui/src/lib/chat-inline-cards.test.ts
import { describe, expect, test } from "bun:test";
import {
  approvalPostureLabel,
  autonomicProposalToMutationPayload,
  autonomicProposalToPrefill,
  connectorStatusMeta,
  createAutonomicFromProposal,
  enableAndConnectServer,
  extractAutonomicProposals,
  extractConnectorOffers,
  formatAutonomicProposalTrigger,
  formatCachedToolCount,
  formatConnectorTransport,
  type AutonomicCreateProposal,
  type ConnectorOfferProposal,
} from "./chat-inline-cards.js";
import type { ChatTurn } from "./stores/chat-types.js";

function baseTurn(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: 1,
    role: "assistant",
    content: "Done.",
    tokensUsed: 10,
    ts: 1_700_000_000_000,
    ...overrides,
  };
}

describe("chat-inline-cards extraction", () => {
  test("returns empty arrays for plain turns without card payloads (backwards compatible)", () => {
    const turn = baseTurn({ content: "Just a regular answer with no proposals." });
    expect(extractAutonomicProposals(turn)).toEqual([]);
    expect(extractConnectorOffers(turn)).toEqual([]);
  });

  test("extracts autonomic proposals from explicit turn payload, fenced block, and tool calls without duplicates", () => {
    const turn = baseTurn({
      content: [
        "I can set up a daily triage bot for you:",
        "```autonomic-proposal",
        JSON.stringify({
          name: "Daily PR Triage",
          description: "Reviews open PRs every weekday morning.",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          toolPosture: "read-only",
          triggerMode: "schedule",
          schedule: "0 9 * * 1-5",
        }),
        "```",
      ].join("\n"),
      autonomicProposals: [
        {
          id: "daily-pr-triage",
          name: "Daily PR Triage",
          description: "Reviews open PRs every weekday morning.",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          toolPosture: "read-only",
          triggerMode: "schedule",
          schedule: "0 9 * * 1-5",
        },
      ],
    });

    const out = extractAutonomicProposals(turn);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe("daily-pr-triage");
    expect(out[0]?.toolPosture).toBe("read-only");
    expect(out[0]?.schedule).toBe("0 9 * * 1-5");
  });

  test("extracts an already-created autonomic card from a successful create_autonomic tool call", () => {
    const turn = baseTurn({
      toolCalls: [
        {
          id: "tc-1",
          name: "create_autonomic",
          status: "done",
          args: {
            id: "nightly-audit",
            name: "Nightly Audit",
            description: "Checks dependency advisories",
            provider: "openai",
            model: "gpt-4.1",
            triggerMode: "schedule",
            schedule: "0 2 * * *",
          },
          result: JSON.stringify({
            ok: true,
            autonomic: {
              id: "nightly-audit",
              name: "Nightly Audit",
              provider: "openai",
              model: "gpt-4.1",
            },
          }),
        },
      ],
    });

    const out = extractAutonomicProposals(turn);
    expect(out).toHaveLength(1);
    expect(out[0]?.createdId).toBe("nightly-audit");
    expect(out[0]?.name).toBe("Nightly Audit");
  });

  test("extracts connector offers from load_mcp_server tool calls and fenced blocks", () => {
    const turn = baseTurn({
      toolCalls: [
        {
          id: "tc-mcp-1",
          name: "load_mcp_server",
          status: "done",
          args: { server: "notion" },
          result: JSON.stringify({
            loaded: false,
            offer: true,
            serverId: "srv-notion",
            name: "notion",
            transport: "streamable-http",
            status: "disabled",
            toolCount: 12,
            error: 'MCP server "notion" is disabled.',
          }),
        },
      ],
      content: [
        "```connector-offer",
        JSON.stringify({
          name: "github",
          transport: "stdio",
          status: "not-connected",
          toolCount: 0,
        }),
        "```",
      ].join("\n"),
    });

    const offers = extractConnectorOffers(turn);
    expect(offers).toHaveLength(2);
    expect(offers[0]).toMatchObject({
      serverId: "srv-notion",
      name: "notion",
      transport: "streamable-http",
      status: "disabled",
      toolCount: 12,
    });
    expect(offers[1]).toMatchObject({
      name: "github",
      transport: "stdio",
      status: "not-connected",
      toolCount: 0,
    });
  });

  test("ignores malformed fenced JSON blocks without throwing", () => {
    const turn = baseTurn({
      content: "```autonomic-proposal\n{not valid json\n```\n```connector-offer\n[1,2,3]\n```",
    });
    expect(extractAutonomicProposals(turn)).toEqual([]);
    expect(extractConnectorOffers(turn)).toEqual([]);
  });
});

describe("chat-inline-cards formatting & payloads", () => {
  test("builds /api/autonomics + /api/triggers payloads and CreateAutonomicModal prefill", () => {
    const proposal: AutonomicCreateProposal = {
      name: "Daily PR Triage",
      description: "Flag risky diffs",
      prompt: "Summarize open PRs",
      toolPosture: "read-only",
      triggerMode: "schedule",
      schedule: "0 9 * * 1-5",
    };
    const { autonomic, trigger } = autonomicProposalToMutationPayload(proposal, "anthropic", "claude-sonnet-4-5");
    expect(autonomic.id).toBe("daily-pr-triage");
    expect(autonomic.provider).toBe("anthropic");
    expect(autonomic.model).toBe("claude-sonnet-4-5");
    expect(autonomic.toolPosture).toBe("read-only");
    expect(autonomic.trigger).toEqual({ mode: "schedule", schedule: "0 9 * * 1-5" });
    expect(trigger).toMatchObject({
      autonomicId: "daily-pr-triage",
      kind: "schedule",
      config: { cron: "0 9 * * 1-5" },
    });

    const prefill = autonomicProposalToPrefill(proposal, "anthropic", "claude-sonnet-4-5");
    expect(prefill.id).toBe("daily-pr-triage");
    expect(prefill.name).toBe("Daily PR Triage");
    expect(prefill.provider).toBe("anthropic");
    expect(prefill.model).toBe("claude-sonnet-4-5");
    expect(prefill.toolPosture).toBe("read-only");
    expect(prefill.triggerMode).toBe("schedule");
    expect(prefill.schedule).toBe("0 9 * * 1-5");
  });

  test("formats trigger, approval posture, connector status, transport, and cached tool count", () => {
    expect(formatAutonomicProposalTrigger({ name: "Bot", triggerMode: "schedule", schedule: "0 9 * * 1-5" })).toContain("0 9 * * 1-5");
    expect(formatAutonomicProposalTrigger({ name: "Bot", triggerMode: "event", event: "github.pr.opened" })).toContain("github.pr.opened");
    expect(formatAutonomicProposalTrigger({ name: "Bot", triggerMode: "manual" })).toBe("Manual · Run on demand");
    expect(approvalPostureLabel({ name: "Bot" })).toBe("Ask before risky tools");
    expect(approvalPostureLabel({ name: "Bot", askBeforeRiskyTools: false })).toBe("Unattended (no approval prompts)");

    expect(connectorStatusMeta("disabled")).toEqual({ label: "Disabled", tone: "warn" });
    expect(connectorStatusMeta("not-connected")).toEqual({ label: "Not connected", tone: "neutral" });
    expect(connectorStatusMeta("needs-sign-in")).toEqual({ label: "Needs sign-in", tone: "accent" });
    expect(connectorStatusMeta("connected")).toEqual({ label: "Connected", tone: "ok" });

    expect(formatConnectorTransport("streamable-http")).toBe("HTTP");
    expect(formatConnectorTransport("stdio")).toBe("stdio");
    expect(formatCachedToolCount(0)).toBe("No cached tools");
    expect(formatCachedToolCount(1)).toBe("1 cached tool");
    expect(formatCachedToolCount(12)).toBe("12 cached tools");
  });
});

describe("chat-inline-cards backend action flows", () => {
  test("createAutonomicFromProposal calls /api/autonomics and optional /api/triggers", async () => {
    const calls: string[] = [];
    const result = await createAutonomicFromProposal(
      {
        name: "Inbox Watcher",
        triggerMode: "event",
        event: "github.pr.opened",
        provider: "anthropic",
      },
      {
        createAutonomic: async (payload) => {
          calls.push(`autonomic:${payload.id}`);
          return {
            ok: true as const,
            data: {
              autonomic: {
                id: payload.id ?? "inbox-watcher",
                name: payload.name ?? "Inbox Watcher",
              } as never,
            },
          };
        },
        createTrigger: async (payload) => {
          calls.push(`trigger:${payload.autonomicId}:${payload.kind}`);
          return { ok: true as const, data: { trigger: { id: "t-1" } as never } };
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["autonomic:inbox-watcher", "trigger:inbox-watcher:event"]);
  });

  test("enableAndConnectServer enables via PATCH and tests via POST, handling authRequired", async () => {
    const offer: ConnectorOfferProposal = {
      serverId: "srv-notion",
      name: "notion",
      transport: "streamable-http",
      status: "disabled",
      toolCount: 4,
    };

    const okRes = await enableAndConnectServer(offer, {
      setEnabled: async () => ({ ok: true, value: true }),
      testServer: async () => ({ ok: true, value: { ok: true, toolCount: 9, checkedAt: 123 } }),
    });
    expect(okRes).toEqual({ ok: true, status: "connected", serverId: "srv-notion", toolCount: 9 });

    const authRes = await enableAndConnectServer(offer, {
      setEnabled: async () => ({ ok: true, value: true }),
      testServer: async () => ({
        ok: true,
        value: { ok: false, error: "Sign in required", authRequired: true },
      }),
    });
    expect(authRes).toEqual({
      ok: false,
      status: "needs-sign-in",
      serverId: "srv-notion",
      error: "Sign in required",
    });
  });
});
