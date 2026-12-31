// Run: bun run repo test apps/cortex/ui/src/lib/components/policy/policy-components.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { resolveEffectivePolicyView } from "../../effective-policy.js";
import { defaultConfig } from "../../types/agent-config.js";

const DIR = import.meta.dir;
const SAMPLE_SUMMARY = {
  reachableTools: 155,
  readOnlyTools: 144,
  mutatingTools: 11,
  mcpServers: 2,
  mcpTools: 146,
  mcpServersAvailable: 2,
  mcpToolsCached: 146,
  mcpServersConnected: 0,
  mcpToolsActive: 0,
  skills: 3,
  disclosure: "discover" as const,
};

describe("Shared policy UI components (Wave B2)", () => {
  it("EffectivePolicyStrip renders true posture, active/lazy counts (no reachable), Active (Classified) shell, and approval/grant count", async () => {
    const view = resolveEffectivePolicyView({
      surface: "chat",
      config: { toolPosture: "auto" },
      catalogSummary: SAMPLE_SUMMARY,
      activeGrantCount: 3,
    });
    const html = await renderComponent(join(DIR, "EffectivePolicyStrip.svelte"), { view });
    expect(html).toContain('data-testid="effective-policy-strip"');
    expect(html).toContain("Auto");
    expect(html).toContain("7 active · 148 lazy");
    expect(html).not.toContain("155 reachable");
    expect(html).toContain("Active (Classified)");
    expect(html).toContain("Ask on risky/unknown");
    expect(html).toContain("MCP read-only hints auto-run");
    expect(html).toContain("3 rules");
  }, 15000);

  it("PostureControl renders clean posture switcher with zero duplicate prose descriptions", async () => {
    const html = await renderComponent(join(DIR, "PostureControl.svelte"), {
      value: "auto",
      surface: "chat",
      summary: SAMPLE_SUMMARY,
      onchange: () => {},
    });
    expect(html).toContain('data-testid="posture-control"');
    expect(html).toContain("7 active · 148 lazy");
    expect(html).not.toContain("155 reachable");
    // Exactly one summary paragraph (zero duplicated posture prose)
    const summaryMatches = html.match(/data-testid="posture-control-summary"/g) ?? [];
    expect(summaryMatches).toHaveLength(1);
    expect(html).toContain("Lean coding core");
  }, 15000);

  it("WorkspaceShellCard shows calm Active (Classified) pill under Auto with accessible runtime options and NO yellow override warning", async () => {
    const config = { ...defaultConfig(), toolPosture: "auto" as const, terminalTools: false };
    const html = await renderComponent(join(DIR, "WorkspaceShellCard.svelte"), {
      config,
      surface: "chat",
    });
    expect(html).toContain("Active (Classified)");
    expect(html).not.toContain("Custom full host shell override");
    expect(html).not.toContain("Full host shell: use at your own risk");
    expect(html).toContain('data-testid="shell-runtime-options"');
    expect(html).toContain("Runs on");
    expect(html).toContain("Shell directory");
    expect(html).toContain("Timeout");
  }, 15000);

  it("ToolsCatalogPanel renders N active · M lazy, MCP Mount eagerly vs Lazy, collapsed disclosure bar, and truthful No tools (chat only) action", async () => {
    const config = { ...defaultConfig(), toolPosture: "auto" as const, mcpServerIds: [] };
    const html = await renderComponent(join(DIR, "ToolsCatalogPanel.svelte"), {
      config,
      surface: "chat",
      catalogSummary: SAMPLE_SUMMARY,
      mcpCatalog: [
        {
          serverId: "docs",
          name: "reactive-agents-docs",
          enabled: true,
          tools: [
            { toolName: "reactive-agents-docs/search_docs", description: "Search docs" },
            { toolName: "reactive-agents-docs/get_doc", description: "Get doc" },
          ],
        },
      ],
    });
    expect(html).toContain('data-testid="tools-counts-pill"');
    expect(html).toContain("7 active · 4 lazy");
    expect(html).toContain("No tools (chat only)");
    expect(html).toContain("Lazy (1-hop)");
    expect(html).toContain("Mount eagerly");
    expect(html).toContain('data-testid="disclosure-bar"');
    expect(html).toContain("Disclosure: discover (Auto posture)");
  }, 15000);

  it("TrustAndApprovalsPanel unifies effective approval behavior, Detach/Block, Judge backend, and TrustRulesPanel", async () => {
    const config = {
      ...defaultConfig(),
      toolPosture: "answer-for-me" as const,
      judgment: { enabled: true, backend: "ollama" as const, model: "qwen3:4b" },
    };
    const html = await renderComponent(join(DIR, "TrustAndApprovalsPanel.svelte"), {
      config,
      surface: "chat",
      skipTrustLoad: true,
      initialGrants: [
        {
          id: "g-1",
          scope: "global",
          scopeOwnerId: "global",
          target: "mcp:docs:*",
          effectCeiling: "read",
          callsUsed: 2,
          costUsedUsd: 0,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 3600_000,
          reason: "Trusted read-only docs",
        },
      ],
    });
    expect(html).toContain("System-1 Judge");
    expect(html).toContain("Detach (ask me)");
    expect(html).toContain("Block (refuse)");
    expect(html).toContain("Answer-for-me Judge");
    expect(html).toContain("mcp:docs:*");
    expect(html).toContain("Revoke");
  }, 15000);

  it("enforces Cortex design-system invariants across all 5 policy components (zero native select, zero native title=)", () => {
    for (const file of [
      "EffectivePolicyStrip.svelte",
      "PostureControl.svelte",
      "WorkspaceShellCard.svelte",
      "ToolsCatalogPanel.svelte",
      "TrustAndApprovalsPanel.svelte",
    ]) {
      const src = readFileSync(join(DIR, file), "utf8");
      expect(src).not.toMatch(/<select[\s>]/);
      expect(src).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
    }
  }, 15000);
});
