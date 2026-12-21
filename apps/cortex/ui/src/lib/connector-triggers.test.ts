// Run: bun run --cwd apps/cortex/ui test src/lib/connector-triggers.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildConnectorToolArgs,
  clampOptionDescription,
  pickDefaultWatchableTool,
  toConnectorSelectOptions,
  toResourceSelectOptions,
  toToolSelectOptions,
} from "./connector-triggers.js";
import { connectorAutomateHref } from "./connector-gallery.js";
import {
  buildTriggerPayload,
  createTriggerDraft,
  validateTriggerDraft,
} from "./trigger-builder-draft.js";
import { DEFAULT_EVENT_CATALOG, formatTriggerSpec, type TriggerRecord } from "./triggers.js";

const UI_ROOT = resolve(import.meta.dir, "..");

describe("Connector-to-Trigger UI helpers & agent-created trigger editing", () => {
  it("maps live discovered resources into grouped searchable Select options and binds tool args", () => {
    const opts = toResourceSelectOptions([
      { id: "db-1", label: "Product Roadmap", kind: "database" },
      { id: "C123", label: "#eng-alerts", kind: "channel" },
    ]);
    expect(opts).toEqual([
      { value: "db-1", label: "Product Roadmap", description: "database · db-1", group: "Databases" },
      { value: "C123", label: "#eng-alerts", description: "channel · C123", group: "Channels" },
    ]);

    const tools = [
      { toolName: "notion/API-post-search", rawName: "API-post-search", description: "Search" },
      { toolName: "notion/query_database", rawName: "query_database", description: "Query DB", resourceArgKey: "database_id" },
    ];
    const picked = pickDefaultWatchableTool(tools, "database");
    expect(picked?.toolName).toBe("notion/query_database");
    expect(toToolSelectOptions(tools)).toHaveLength(2);
    expect(buildConnectorToolArgs(picked, "db-1")).toEqual({ database_id: "db-1" });
    expect(connectorAutomateHref("srv-notion")).toBe("/autonomics?tab=triggers&connector=srv-notion");
  });

  it("hydrates, edits, validates, and rebuilds an agent-created mcp_poll trigger seamlessly", () => {
    const agentCreated: TriggerRecord = {
      id: "trig-agent-notion",
      autonomicId: "roadmap-bot",
      name: "Watch Notion Roadmap",
      kind: "mcp_poll",
      enabled: true,
      config: {
        mcpPoll: {
          serverId: "srv-notion",
          serverName: "notion",
          toolName: "notion/query_database",
          toolArgs: { database_id: "db-roadmap" },
          resourceId: "db-roadmap",
          resourceLabel: "Product Roadmap",
          resourceKind: "database",
          watchMode: "updates",
          intervalSec: 120,
          eventName: "notion.database.updated",
          coalesceWindowMs: 5000,
          maxConsecutiveFailures: 4,
        },
      },
      matchers: { logic: "and", conditions: [] },
      flowControl: {},
      promptTemplate: "Review {{event.name}}",
      firedCount: 0,
      suppressedCount: 0,
      lastFiredAt: null,
      lastOutcome: null,
      createdAt: 1000,
      updatedAt: 1000,
    };

    expect(formatTriggerSpec(agentCreated)).toBe("Product Roadmap · 120s");

    const draft = createTriggerDraft({
      editing: agentCreated,
      defaultAutonomicId: "",
      firstAutonomicId: "roadmap-bot",
      catalog: DEFAULT_EVENT_CATALOG,
    });
    expect(draft.kind).toBe("mcp_poll");
    expect(draft.mcpServerId).toBe("srv-notion");
    expect(draft.mcpResourceId).toBe("db-roadmap");
    expect(draft.mcpToolName).toBe("notion/query_database");
    expect(draft.mcpIntervalSec).toBe("120");
    expect(draft.mcpCoalesceWindowMs).toBe("5000");
    expect(draft.mcpMaxConsecutiveFailures).toBe("4");
    expect(validateTriggerDraft(draft)).toBeNull();

    // User fine-tunes cadence in UI dropdown and saves
    draft.mcpIntervalSec = "300";
    const payload = buildTriggerPayload(draft);
    expect(payload.kind).toBe("mcp_poll");
    expect(payload.config?.mcpPoll?.intervalSec).toBe(300);
    expect(payload.config?.mcpPoll?.serverId).toBe("srv-notion");
    expect(payload.config?.mcpPoll?.resourceId).toBe("db-roadmap");
    expect(payload.config?.mcpPoll?.toolArgs).toEqual({ database_id: "db-roadmap" });
  });

  it("clamps multi-line MCP tool descriptions to 1 crisp line and formats connector Select options with green ready dot", () => {
    const longDesc = [
      "Searches all Notion pages and databases shared with the integration.",
      "Supports filtering by object type, sorting by last_edited_time,",
      "and paginating through large workspaces with start_cursor.",
      "Returns structured page objects with parent metadata.",
    ].join("\n");

    const clamped = clampOptionDescription(longDesc);
    expect(clamped).toBeDefined();
    expect(clamped).not.toContain("\n");
    expect(clamped!.length).toBeLessThanOrEqual(75);
    expect(clamped!.endsWith("…")).toBe(true);

    const toolOpts = toToolSelectOptions([
      { toolName: "notion/API-post-search", rawName: "API-post-search", description: longDesc },
    ]);
    expect(toolOpts[0]?.description?.length).toBeLessThanOrEqual(75);
    expect(toolOpts[0]?.description).not.toContain("\n");

    const connOpts = toConnectorSelectOptions([
      {
        serverId: "srv-notion",
        name: "Notion",
        presetId: "notion",
        tagline: "Workspace pages, databases, and comments",
        cachedToolCount: 77,
        status: "connected",
        ready: true,
      },
    ]);
    expect(connOpts).toEqual([
      {
        value: "srv-notion",
        label: "Notion · 77 tools · Ready",
        description: "Workspace pages, databases, and comments",
        dot: "ok",
      },
    ]);
  });

  it("enforces TriggerBuilder + ConnectorTriggerSection progressive-disclosure & design-system invariants", () => {
    const sectionSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/autonomics/ConnectorTriggerSection.svelte"),
      "utf-8",
    );
    const builderSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/autonomics/TriggerBuilder.svelte"),
      "utf-8",
    );
    const advancedSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/autonomics/TriggerAdvancedSection.svelte"),
      "utf-8",
    );
    const selectSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/kit/Select.svelte"),
      "utf-8",
    );
    const cardSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/tools/ConnectorCard.svelte"),
      "utf-8",
    );

    // Compact searchable Connector Select (no 8-card grid)
    expect(sectionSrc).toContain("Ready — no external setup");
    expect(sectionSrc).toContain("tb-mcp-connector-select");
    expect(sectionSrc).toContain("tb-mcp-resource-select");
    expect(sectionSrc).toContain("tb-mcp-watch-mode");
    expect(sectionSrc).toContain("<Select");
    expect(sectionSrc).not.toContain("ct-grid");
    expect(sectionSrc).not.toMatch(/<select[\s>]/);
    expect(sectionSrc).not.toMatch(/\btitle=/);

    // Compact 1-row segmented source bar (no 9-card kind-grid) + collapsed-by-default Advanced disclosure
    expect(builderSrc).toContain("tb-source-bar");
    expect(builderSrc).not.toContain("kind-grid");
    expect(builderSrc).toContain("ConnectorTriggerSection");
    expect(builderSrc).toContain("TriggerAdvancedSection");
    expect(builderSrc).toContain("let advancedOpen = $state(false)");
    expect(builderSrc).not.toMatch(/<select[\s>]/);

    expect(advancedSrc).toContain("tb-advanced-toggle");
    expect(advancedSrc).toContain("tb-advanced-panel");
    expect(advancedSrc).toContain("tb-mcp-tool-select");
    expect(advancedSrc).toContain("tb-mcp-cadence");
    expect(advancedSrc).not.toMatch(/<select[\s>]/);

    // Select clamps descriptions to 1 crisp line
    expect(selectSrc).toContain("-webkit-line-clamp: 1");
    expect(selectSrc).toContain("use:tooltip");

    expect(cardSrc).toContain("cg-automate-");
    expect(cardSrc).toContain("connectorAutomateHref");
  });
});
