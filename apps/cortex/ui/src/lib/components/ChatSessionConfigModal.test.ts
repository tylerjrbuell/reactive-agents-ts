// Run: bun run repo test apps/cortex/ui/src/lib/components/ChatSessionConfigModal.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";
import { defaultConfig } from "../types/agent-config.js";

const modalFile = join(import.meta.dir, "ChatSessionConfigModal.svelte");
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
  skills: 2,
  disclosure: "discover" as const,
};

describe("ChatSessionConfigModal (5-tab zero-scroll unified modal)", () => {
  const baseProps = (overrides: Record<string, unknown> = {}) => ({
    open: true,
    mode: "create" as const,
    name: "",
    config: { ...defaultConfig(), toolPosture: "auto" as const, terminalTools: false },
    autoName: true,
    autoCompact: true,
    enableTools: true,
    initialCatalogSummary: SAMPLE_SUMMARY,
    initialGrants: [
      {
        id: "g-1",
        scope: "global" as const,
        scopeOwnerId: "global",
        target: "mcp:docs:*",
        effectCeiling: "read" as const,
        callsUsed: 1,
        costUsedUsd: 0,
        createdAt: Date.now() - 1000,
        expiresAt: Date.now() + 3600_000,
      },
    ],
    skipNetwork: true,
    onCancel: () => {},
    onSubmit: () => {},
    ...overrides,
  });

  it("renders persistent EffectivePolicyStrip, all 5 tabs with Trust count badge, and More overflow button", async () => {
    const html = await renderComponent(modalFile, baseProps({ initialTab: "general" }));
    expect(html).toContain('data-testid="chat-config-policy-strip"');
    expect(html).toContain("7 active · 148 lazy");
    expect(html).not.toContain("155 reachable");
    expect(html).toContain("Active (Classified)");
    expect(html).toContain('data-testid="config-tab-general"');
    expect(html).toContain('data-testid="config-tab-permissions"');
    expect(html).toContain('data-testid="config-tab-tools"');
    expect(html).toContain('data-testid="config-tab-model"');
    expect(html).toContain("Trust &amp; Judge (1)");
    expect(html).toContain('data-testid="config-modal-more-btn"');
  }, 15000);

  it("Permissions & Shell tab shows calm Active (Classified) pill under Auto with zero yellow override box and accessible runtime options", async () => {
    const html = await renderComponent(modalFile, baseProps({ initialTab: "permissions" }));
    expect(html).toContain('data-testid="config-pane-permissions"');
    expect(html).toContain("Active (Classified)");
    expect(html).not.toContain("Custom full host shell override");
    expect(html).not.toContain("Full host shell: use at your own risk");
    expect(html).toContain('data-testid="shell-runtime-options"');
    // Exactly one posture summary paragraph (zero duplicated prose)
    const summaries = html.match(/data-testid="chat-modal-posture-summary"/g) ?? [];
    expect(summaries).toHaveLength(1);
  }, 15000);

  it("Model & Loop tab includes Auto-compact toggle enabled by default", async () => {
    const html = await renderComponent(modalFile, baseProps({ initialTab: "model" }));
    expect(html).toContain('data-testid="config-pane-model"');
    expect(html).toContain("Auto-compact context");
    expect(html).toContain("75–80% of input budget");
  }, 15000);

  it("enforces Cortex design-system invariants (zero native select, zero native title=)", () => {
    const src = readFileSync(modalFile, "utf8");
    expect(src).not.toMatch(/<select[\s>]/);
    expect(src).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
  }, 15000);
});
