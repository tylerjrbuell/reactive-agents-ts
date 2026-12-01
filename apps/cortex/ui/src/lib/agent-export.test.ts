import { describe, it, expect } from "bun:test";
import {
  agentExportFilename,
  exportNameOf,
  agentImportNotes,
  agentSourceBody,
  fetchAgentFile,
  fetchAgentSource,
  importAgentFile,
  type AgentFileImport,
} from "./agent-export.js";
import { cortexRunsPostBody } from "./cortex-runs-post-body.js";
import { defaultConfig, type AgentConfig } from "./types/agent-config.js";

describe("agentSourceBody", () => {
  it("is the desk-run body without the prompt, named by the export", () => {
    const cfg = { ...defaultConfig(), provider: "anthropic", model: "claude-sonnet-4-6", tools: ["web-search"] };
    const body = agentSourceBody(cfg, "Research Bot");
    const { prompt: _p, ...run } = cortexRunsPostBody("", cfg);
    expect(body).toEqual({ ...run, agentName: "Research Bot" });
    expect("prompt" in body).toBe(false);
  });

  it("falls back to the config's agent name, else sends none", () => {
    expect(agentSourceBody({ ...defaultConfig(), agentName: "own" }, "  ").agentName).toBe("own");
    expect(agentSourceBody(defaultConfig(), "").agentName).toBeUndefined();
  });

  it("hydrates a sparse stored config instead of crashing", () => {
    // Saved agents can carry configs that predate newer fields.
    const sparse = { provider: "ollama", model: "qwen3:4b" } as unknown as AgentConfig;
    const body = agentSourceBody(sparse, "Legacy");
    expect(body.provider).toBe("ollama");
    expect(body.model).toBe("qwen3:4b");
  });
});

describe("fetchAgentSource", () => {
  it("posts the body and returns source + notInCode", async () => {
    let seen: { url: string; body: unknown } | undefined;
    const r = await fetchAgentSource(defaultConfig(), "Bot", async (url, init) => {
      seen = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ source: "code", notInCode: [{ setting: "Meta tools", call: "withMetaTools" }] }));
    });
    expect(seen?.url).toEndWith("/api/agent-config/source");
    expect((seen?.body as { agentName?: string }).agentName).toBe("Bot");
    expect(r).toEqual({ ok: true, value: { source: "code", notInCode: [{ setting: "Meta tools", call: "withMetaTools" }], referencedGlobals: { plain: 0, secret: 0 } } });
  });

  it("asks for the variables bundle only when told to, and reads the referenced count", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ source: "c", notInCode: [], referencedGlobals: { plain: 2, secret: 1 } }));
    };
    const off = await fetchAgentSource(defaultConfig(), "Bot", fetchImpl);
    const on = await fetchAgentSource(defaultConfig(), "Bot", fetchImpl, true);
    expect("includeVariables" in bodies[0]!).toBe(false);
    expect(bodies[1]?.includeVariables).toBe(true);
    expect(off.ok && off.value.referencedGlobals).toEqual({ plain: 2, secret: 1 });
    expect(on.ok).toBe(true);
  });

  it("returns the server's error on a failed export", async () => {
    const r = await fetchAgentSource(defaultConfig(), "Bot", async () => new Response(JSON.stringify({ error: "bad config" }), { status: 400 }));
    expect(r).toEqual({ ok: false, error: "bad config" });
  });

  it("returns a network failure as an error", async () => {
    const r = await fetchAgentSource(defaultConfig(), "Bot", async () => {
      throw new Error("offline");
    });
    expect(r).toEqual({ ok: false, error: "offline" });
  });
});

describe("agentExportFilename", () => {
  it("slugs the name", () => {
    expect(agentExportFilename("Research Bot!", "ts")).toBe("research-bot.ts");
    expect(agentExportFilename("Research Bot!", "agent.json")).toBe("research-bot.agent.json");
    expect(agentExportFilename("  ", "agent.json")).toBe("agent.agent.json");
  });
});

describe("fetchAgentFile", () => {
  it("posts the export body and returns the Agent Spec document + notInFile", async () => {
    let seen: { url: string; body: unknown } | undefined;
    const doc = { component_type: "Agent", name: "Bot" };
    const r = await fetchAgentFile(defaultConfig(), "Bot", async (url, init) => {
      seen = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ document: doc, notInFile: [{ setting: "Judgment backend", call: "withJudgment" }] }));
    }, false, async () => ({ options: [] }));
    expect(seen?.url).toEndWith("/api/agent-config/file");
    expect(seen?.body).toEqual(agentSourceBody(defaultConfig(), "Bot"));
    expect(r).toEqual({ ok: true, value: { document: doc, notInFile: [{ setting: "Judgment backend", call: "withJudgment" }], referencedGlobals: { plain: 0, secret: 0 } } });
  });

  it("returns the server's error on a failed export", async () => {
    const r = await fetchAgentFile(defaultConfig(), "Bot", async () => new Response(JSON.stringify({ error: "bad config" }), { status: 400 }));
    expect(r).toEqual({ ok: false, error: "bad config" });
  });
});

describe("importAgentFile", () => {
  it("sends the file text and reads the import", async () => {
    let body: unknown;
    const r = await importAgentFile("{}", async (_url, init) => {
      body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          format: "agent-spec",
          fields: { agentName: "x" },
          requiredTools: ["lookup"],
          missingSecrets: [],
          ignored: ["description"],
          unmatchedMcpServers: [],
          droppedTelemetry: ["observability.cortex"],
        }),
      );
    });
    expect(body).toEqual({ text: "{}" });
    expect(r).toEqual({
      ok: true,
      value: {
        format: "agent-spec",
        fields: { agentName: "x" },
        requiredTools: ["lookup"],
        missingSecrets: [],
        ignored: ["description"],
        unmatchedMcpServers: [],
        droppedTelemetry: ["observability.cortex"],
      },
    });
  });

  it("reads a server without droppedTelemetry as none dropped", async () => {
    const r = await importAgentFile("{}", async () =>
      new Response(JSON.stringify({ format: "agent-config", fields: {}, requiredTools: [], missingSecrets: [], ignored: [], unmatchedMcpServers: [] })),
    );
    expect(r.ok && r.value.droppedTelemetry).toEqual([]);
  });

  it("returns the server's message for a file it cannot read (a Flow root)", async () => {
    const r = await importAgentFile("{}", async () =>
      new Response(JSON.stringify({ error: 'Agent Spec root component_type "Flow" is not supported yet', reason: "unsupported-component" }), { status: 422 }),
    );
    expect(r).toEqual({ ok: false, error: 'Agent Spec root component_type "Flow" is not supported yet' });
  });
});

describe("agentImportNotes", () => {
  const base: AgentFileImport = {
    format: "agent-spec",
    fields: {},
    requiredTools: [],
    missingSecrets: [],
    ignored: [],
    unmatchedMcpServers: [],
    droppedTelemetry: [],
  };

  it("is empty when everything carried over", () => {
    expect(agentImportNotes(base)).toEqual([]);
  });

  it("names each kind of loss", () => {
    const notes = agentImportNotes({
      ...base,
      requiredTools: ["lookup_order"],
      unmatchedMcpServers: ["docs"],
      missingSecrets: ["GITHUB_TOKEN"],
      ignored: ["description"],
      droppedTelemetry: ["reactiveIntelligence.telemetry", "observability.cortex"],
      llmUrl: "http://gpu-box:11434",
    });
    expect(notes.map((n) => n.items)).toEqual([
      ["lookup_order"],
      ["docs"],
      ["GITHUB_TOKEN"],
      ["reactiveIntelligence.telemetry", "observability.cortex"],
      ["description"],
      ["http://gpu-box:11434"],
    ]);
    expect(notes[0]?.label).toContain("Tools defined in code");
    expect(notes[1]?.label).toContain("MCP servers not saved");
    expect(notes[3]?.label).toContain("send run data off this machine");
  });
});

describe("exportNameOf: the name every Export entry point gives an agent", () => {
  it("is the agent's name, else the config's agent name, else 'agent'", () => {
    expect(exportNameOf(" Researcher ", { ...defaultConfig(), agentName: "own" })).toBe("Researcher");
    expect(exportNameOf("", { ...defaultConfig(), agentName: " own " })).toBe("own");
    expect(exportNameOf(undefined, defaultConfig())).toBe("agent");
  });
});

describe("a non-array `variables` never reaches the export body malformed", () => {
  it("a record or string value exports as a clean list", () => {
    const base = { ...defaultConfig(), provider: "ollama", systemPrompt: "x" };
    const clean = agentSourceBody(base, "Bot");
    expect(agentSourceBody({ ...base, variables: { company: "Acme" } } as unknown as AgentConfig, "Bot").variables).toEqual([
      { name: "company", type: "string", required: false, default: "Acme" },
    ]);
    expect(agentSourceBody({ ...base, variables: "company" } as unknown as AgentConfig, "Bot")).toEqual(clean);
  });
});
