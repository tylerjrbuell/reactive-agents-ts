// Run: bun run --cwd apps/cortex/ui test src/lib/connector-triggers.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildConnectorToolArgs,
  pickDefaultWatchableTool,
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

  it("enforces TriggerBuilder + ConnectorCard design-system invariants (Ready badge, kit Select, zero native select/title)", () => {
    const sectionSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/autonomics/ConnectorTriggerSection.svelte"),
      "utf-8",
    );
    const builderSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/autonomics/TriggerBuilder.svelte"),
      "utf-8",
    );
    const cardSrc = readFileSync(
      resolve(UI_ROOT, "lib/components/tools/ConnectorCard.svelte"),
      "utf-8",
    );

    expect(sectionSrc).toContain("Ready — no external setup");
    expect(sectionSrc).toContain("tb-mcp-resource-select");
    expect(sectionSrc).toContain("<Select");
    expect(sectionSrc).not.toMatch(/<select[\s>]/);
    expect(sectionSrc).not.toMatch(/\btitle=/);

    expect(builderSrc).toContain("ConnectorTriggerSection");
    expect(cardSrc).toContain("cg-automate-");
    expect(cardSrc).toContain("connectorAutomateHref");
  });
});
