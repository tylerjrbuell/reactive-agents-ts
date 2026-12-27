// Run: bun run --cwd apps/cortex/ui test src/lib/item-354-pause-and-approval-ui.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { get } from "svelte/store";
import { render } from "svelte/server";
import type { Component } from "svelte";
import type { ApprovalRequest } from "@reactive-agents/ui-core";
import { registerSvelteLoader } from "./components/kit/test-render.js";
import { chatStore } from "./stores/chat-store.js";
import { pausedTurnFromApproval } from "./stores/chat-hydrate.js";
import { formatGrantOptionDetail } from "./approval-split-scope.js";
import { resolveMcpTrustMode, resolveMcpTrustModeSelectValue } from "./trust-rules.js";
import { buildMcpPayload, mcpDraftFromRow } from "./tool-workshop.js";

registerSvelteLoader();
const { default: CortexApprovalCard } = await import("./components/CortexApprovalCard.svelte");

const htmlOf = <P extends object>(c: Component<P>, props: NoInfer<P>): string =>
  render(c, { props }).body.replace(/<!--[^]*?-->/g, "");
const noop = () => {};

type FetchFn = typeof globalThis.fetch;
const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

function sseStreamResponse(frames: readonly string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("Item 354 — Cortex UI pause context, ApprovalCard polish, and MCP auto trust default", () => {
  test("chatStore refreshTurns preserves live pre-pause tool calls and thinking when paused === true", async () => {
    const pending = {
      runId: "r-ctx-1",
      sessionId: "s-ctx-1",
      userMessage: "Inspect docs",
      gateId: "g-ctx-1",
      toolName: "docs/list_docs",
      args: {},
      createdAt: 1000,
    };
    let paused = false;
    globalThis.fetch = (async (url: string) => {
      const json = (b: unknown) =>
        new Response(JSON.stringify(b), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (url.endsWith("/api/chat/sessions")) {
        return json([
          { sessionId: "s-ctx-1", name: "S-ctx", agentConfig: {}, createdAt: 1, lastUsedAt: 1 },
        ]);
      }
      if (url.endsWith("/api/chat/sessions/s-ctx-1")) {
        return json({
          sessionId: "s-ctx-1",
          name: "S-ctx",
          agentConfig: {},
          createdAt: 1,
          lastUsedAt: 1,
          turns: [],
          todo: paused ? [{ id: "1", content: "Load docs", status: "done" }] : [],
          pendingApprovals: paused ? [pending] : [],
        });
      }
      if (url.endsWith("/api/chat/sessions/s-ctx-1/chat/stream")) {
        paused = true;
        return sseStreamResponse([
          'data: {"_tag":"ThoughtEmitted","content":"Loading MCP server first","iteration":1}\n\n',
          'data: {"_tag":"ToolCallStarted","toolName":"load_mcp_server","callId":"c1","arguments":{"server":"docs"}}\n\n',
          'data: {"_tag":"ToolCallCompleted","toolName":"load_mcp_server","callId":"c1","durationMs":15,"success":true,"result":"Connected"}\n\n',
          'data: {"_tag":"StreamCompleted","output":"Run paused — awaiting human approval.","metadata":{"tokensUsed":12},"status":"awaiting-approval","pendingApproval":{"runId":"r-ctx-1","gateId":"g-ctx-1","toolName":"docs/list_docs","args":{}}}\n\n',
        ]);
      }
      return new Response("{}", { status: 500 });
    }) as FetchFn;

    await chatStore.loadSessions();
    await chatStore.selectSession("s-ctx-1");
    await chatStore.sendMessageStream("Inspect docs");

    const state = get(chatStore);
    expect(state.activeTodo.length).toBe(1);
    expect(state.activePendingApprovals.length).toBe(1);
    const pa = state.activePendingApprovals[0]!;
    expect(pa.pausedTurnTrace?.toolCalls?.some((c) => c.name === "load_mcp_server")).toBe(true);
    expect(pa.pausedTurnTrace?.reasoningSteps?.length).toBeGreaterThan(0);

    const hydrated = pausedTurnFromApproval(pa);
    expect(hydrated).not.toBeNull();
    expect(hydrated!.toolCalls?.[0]?.name).toBe("load_mcp_server");
  });

  test("CortexApprovalCard deduplicates triplicate Previous grant expired copy, shows Renew 24h, and shows Read-only hint badge", () => {
    const expiredApproval: ApprovalRequest = {
      runId: "r-exp",
      gateId: "g-exp",
      toolName: "reactive-agents-docs/list_docs",
      args: {},
      pauseReasonKind: "grant-expired",
      reason: "Grant expired 14h ago (mcp:reactive-agents-docs:*)",
      callsUsed: 3,
      maxCalls: 3,
    };
    const expiredHtml = htmlOf(CortexApprovalCard, {
      approval: expiredApproval,
      onApprove: noop,
      onDeny: noop,
    });
    expect(expiredHtml).not.toContain('data-testid="approval-reason-callout"');
    expect(expiredHtml).toContain("Grant expired 14h ago (mcp:reactive-agents-docs:*)");
    expect(expiredHtml).toContain("Renew 24h");

    const readOnlyHintHtml = htmlOf(CortexApprovalCard, {
      approval: {
        runId: "r-ro",
        gateId: "g-ro",
        toolName: "reactive-agents-docs/list_docs",
        args: {},
        pauseReasonKind: "mcp-untrusted-readonly-hint",
      },
      onApprove: noop,
      onDeny: noop,
    });
    expect(readOnlyHintHtml).toContain("Read-only hint");
  });

  test("formatGrantOptionDetail reflects selected scope and TTL directly in split menu subtitle", () => {
    expect(
      formatGrantOptionDetail(
        { id: "mcp-tool", detail: "Remember list_docs", target: "mcp:reactive-agents-docs:list_docs" },
        "session",
        "30m",
      ),
    ).toBe("Allow list_docs for this session (30m)");
    expect(
      formatGrantOptionDetail(
        { id: "mcp-server-readonly", detail: "Skip prompts", target: "mcp:reactive-agents-docs:*" },
        "global",
        "always",
      ),
    ).toBe("Skip prompts for read-only calls on reactive-agents-docs globally (forever)");
  });

  test("MCP server trustMode UI helper distinguishes unset auto-default from explicit ask override", () => {
    expect(resolveMcpTrustModeSelectValue({})).toBe("");
    expect(resolveMcpTrustMode({}, "auto")).toBe("trust-hints");
    expect(resolveMcpTrustMode({ trustMode: "ask" }, "auto")).toBe("ask");
    expect(resolveMcpTrustModeSelectValue({ trustMode: "ask" })).toBe("ask");

    const draftUnset = mcpDraftFromRow({
      serverId: "s1",
      name: "docs",
      config: { name: "docs", transport: "streamable-http", endpoint: "https://docs.example/mcp" },
      tools: [],
    });
    expect(draftUnset.trustMode).toBeUndefined();
    expect(buildMcpPayload(draftUnset).trustMode).toBeUndefined();

    const payloadExplicitAsk = buildMcpPayload({ ...draftUnset, trustMode: "ask" });
    expect(payloadExplicitAsk.trustMode).toBe("ask");
  });
});
