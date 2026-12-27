import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { updateAutonomicApi } from "../../autonomics.js";
import { deleteMemoryEntry, fetchMemory } from "../../memory-studio.js";

const DIR = import.meta.dir;
const read = (file: string) => readFileSync(join(DIR, file), "utf8");

describe("BotSettingsPanel suite structure & invariants", () => {
  const panelSrc = read("BotSettingsPanel.svelte");
  const soulMemorySrc = read("BotSoulMemoryCard.svelte");
  const accessSrc = read("BotAccessCard.svelte");
  const memoryDrawerSrc = read("BotMemoryDrawer.svelte");
  const strategyTierSrc = read("BotStrategyTierRow.svelte");
  const egressSrc = read("BotEgressPolicyRow.svelte");
  const auditSrc = read("BotAuditLogRow.svelte");
  const allSrc = `${panelSrc}\n${soulMemorySrc}\n${accessSrc}\n${memoryDrawerSrc}\n${strategyTierSrc}\n${egressSrc}\n${auditSrc}`;

  it("renders all 6 Orca-caliber grouped sections", () => {
    expect(panelSrc).toContain('data-testid="bot-settings-agent"');
    expect(panelSrc).toContain('data-testid="bot-settings-permissions"');
    expect(panelSrc).toContain('data-testid="bot-settings-triggers"');
    expect(soulMemorySrc).toContain('data-testid="bot-settings-soul-memory"');
    expect(accessSrc).toContain('data-testid="bot-settings-access"');
    expect(panelSrc).toContain('data-testid="bot-settings-notifications"');
    expect(panelSrc).toContain('data-testid="bs-row-dynamic-subagents"');
    expect(panelSrc).toContain("Dynamic subagents");
  });

  it("enforces Cortex design-system invariants (zero native select/title, reuses shared services)", () => {
    expect(allSrc).not.toMatch(/<select[\s>]/);
    expect(allSrc).not.toMatch(/\stitle=/);
    expect(panelSrc).toContain("PostureControl");
    expect(panelSrc).toContain("EffectivePolicyStrip");
    expect(panelSrc).toContain("TriggersPanel");
    expect(panelSrc).toContain("untrack");
    expect(panelSrc).toContain("loadProviders");
    expect(panelSrc).toContain("fetchModelsForProvider");
    expect(panelSrc).toContain("modelSelectOption");
    expect(memoryDrawerSrc).toContain("deleteMemoryEntry");
  });

  it("persists Soul edit and Notifications mute toggle through existing PATCH /api/autonomics/:id", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: input, method: init?.method, body });
      return new Response(
        JSON.stringify({
          autonomic: {
            id: "crypto-bot",
            name: "Crypto Bot",
            configured: true,
            status: "active",
            manifest: null,
            policySummary: null,
            toolPosture: "auto",
            provider: "ollama",
            model: "qwen3:8b",
            maxIterations: 25,
            askBeforeRiskyTools: true,
            budget: null,
            notifications: body?.notifications ?? { muted: false },
            systemPrompt: body?.systemPrompt ?? null,
            prompt: body?.prompt ?? null,
            trigger: { mode: "manual" },
            schedule: null,
            processRunning: false,
            lastFiredAt: null,
            lastRunAt: null,
            runCount: 0,
            createdAt: 1,
            updatedAt: 2,
            summary: {
              workItemCount: 0,
              pendingGateCount: 0,
              pendingWaitCount: 0,
              activeCount: 0,
              needsYouCount: 0,
              lastStimulusAt: null,
              lastStimulusOutcome: null,
              lastUpdatedAt: null,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const soulRes = await updateAutonomicApi(
      "crypto-bot",
      { systemPrompt: "Always check live spot prices before summarizing." },
      "http://localhost:4399",
      fetcher,
    );
    expect(soulRes.ok).toBe(true);
    if (soulRes.ok) {
      expect(soulRes.data.autonomic.systemPrompt).toBe(
        "Always check live spot prices before summarizing.",
      );
    }

    const muteRes = await updateAutonomicApi(
      "crypto-bot",
      { notifications: { muted: true } },
      "http://localhost:4399",
      fetcher,
    );
    expect(muteRes.ok).toBe(true);
    if (muteRes.ok) {
      expect(muteRes.data.autonomic.notifications).toEqual({ muted: true });
    }
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "PATCH"]);
  });

  it("views and deletes a poisoned semantic memory note via /api/memory/:agentId", async () => {
    let semantic = [
      {
        id: "sem-poisoned-1",
        content: "Cannot fetch live crypto prices without external API.",
        summary: "Stale capability limitation",
        importance: 0.9,
        verified: false,
        tags: ["market-data", "capability-limitation"],
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        accessCount: 4,
        lastAccessedAt: "2026-12-20T01:00:00.000Z",
      },
    ];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "DELETE" && url.includes("/semantic/sem-poisoned-1")) {
        semantic = semantic.filter((s) => s.id !== "sem-poisoned-1");
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          agentId: "crypto-bot",
          available: true,
          dbPath: "/tmp/memory.db",
          semantic,
          procedural: [],
          episodic: [],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const before = await fetchMemory("crypto-bot", undefined, mockFetch);
    expect(before.semantic).toHaveLength(1);
    expect(before.semantic[0]?.tags).toEqual(["market-data", "capability-limitation"]);

    await deleteMemoryEntry("crypto-bot", "semantic", "sem-poisoned-1", mockFetch);

    const after = await fetchMemory("crypto-bot", undefined, mockFetch);
    expect(after.semantic).toHaveLength(0);
  });
});
