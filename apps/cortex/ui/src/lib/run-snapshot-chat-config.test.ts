import { describe, expect, it } from "bun:test";
import {
  chatConfigFromImportedSnapshot,
  hasRedactionMarker,
  loadSnapshotChatConfig,
  runConfigSnapshotOf,
  stripRedactionMarkers,
  type RunConfigSnapshot,
} from "./run-snapshot-chat-config.js";
import { runToChatSession } from "./run-to-chat-session.js";
import { chatConfigNotice } from "./run-chat-config.js";

// What `config.snapshot` holds for a fully configured agent (AgentConfig JSON, MCP secrets redacted).
const fullSnapshot = {
  name: "ops-bot",
  provider: "anthropic",
  model: "claude-sonnet-4",
  systemPrompt: "You are the ops bot.",
  persona: { name: "Ops", role: "SRE" },
  reasoning: { defaultStrategy: "plan-execute-reflect" },
  execution: { maxIterations: 14 },
  memory: { tier: "enhanced" },
  guardrails: { injection: true, pii: true },
  tools: { allowedTools: ["web-search", "file-read"], terminal: true, workspace: "/srv/ops" },
  mcpServers: [{ name: "github", transport: "stdio", command: "gh-mcp", env: { TOKEN: "[redacted:TOKEN]" } }],
};

// What the server's agent file import returns for it (`agentConfigToCortexFields`: Lab fields, saved MCP matched by name).
const importedFields = {
  agentName: "ops-bot",
  provider: "anthropic",
  model: "claude-sonnet-4",
  systemPrompt: "You are the ops bot.",
  persona: { enabled: true, name: "Ops", role: "SRE", background: "", instructions: "", tone: "", traits: [], responseStyle: "" },
  strategy: "plan-execute-reflect",
  maxIterations: 14,
  memory: { working: true, episodic: true, semantic: false },
  guardrails: { enabled: true, injection: true, pii: true, toxicity: false, customBlocklist: [] },
  tools: ["web-search", "file-read"],
  terminalTools: true,
  workspace: "/srv/ops",
  mcpServerIds: ["mcp-1"],
};

const reply = (fields: Record<string, unknown>, unmatched: string[] = []) => async () =>
  new Response(JSON.stringify({ format: "agent-config", fields, unmatchedMcpServers: unmatched }), { status: 200 });

const snap = (snapshot: Record<string, unknown>, truncated = false): RunConfigSnapshot => ({ snapshot, truncated });

describe("runConfigSnapshotOf", () => {
  it("reads config.snapshot and the truncated flag from the first AgentStarted", () => {
    const events = [{ type: "X", payload: {} }, { type: "AgentStarted", payload: { config: { snapshot: { name: "a" }, snapshotTruncated: true } } }];
    expect(runConfigSnapshotOf(events)).toEqual({ snapshot: { name: "a" }, truncated: true });
  });
  it("is undefined for a run without a snapshot", () => {
    expect(runConfigSnapshotOf([{ type: "AgentStarted", payload: { config: { builder: {} } } }])).toBeUndefined();
    expect(runConfigSnapshotOf([])).toBeUndefined();
  });
});

describe("redaction markers", () => {
  it("strips every string holding a marker, at any depth", () => {
    const out = stripRedactionMarkers({ a: "[redacted:A]", b: { c: "x [redacted:C]", d: "ok" }, e: ["[redacted:E]", "fine"] });
    expect(out).toEqual({ b: { d: "ok" }, e: ["fine"] });
    expect(hasRedactionMarker(out)).toBe(false);
  });
});

describe("loadSnapshotChatConfig", () => {
  it("a snapshot with tools, memory, persona, prompt, guardrails, MCP and workspace inherits all of them and defaults nothing", async () => {
    const out = await loadSnapshotChatConfig(snap(fullSnapshot), reply(importedFields));
    expect(out).toBeDefined();
    expect(out?.defaulted.filter((d) => d.field !== "MCP secrets")).toEqual([]);
    expect(out?.inherited).toEqual(["provider", "model", "iterations", "strategy", "tools", "memory", "persona", "prompt", "guardrails", "MCP", "workspace"]);
    expect(out?.config).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-4",
      strategy: "plan-execute-reflect",
      maxIterations: 14,
    });
    // Allowlist: only provider/model/maxIterations/strategy ride in `config`; the rest waits for the user's confirm.
    for (const k of ["systemPrompt", "terminalTools", "workspace", "mcpServerIds", "tools", "memory", "persona", "guardrails"]) expect(out?.config[k]).toBeUndefined();
    expect(out?.withheld.map((g) => g.label)).toEqual(["terminal", "workspace", "MCP servers", "system prompt", "other settings"]);
    expect(out?.withheld.find((g) => g.label === "other settings")?.config).toMatchObject({ tools: ["web-search", "file-read"], memory: { working: true, episodic: true, semantic: false } });
  });

  it("a redacted MCP marker never reaches the request or the chat config, and 'MCP secrets' needs attention", async () => {
    let sent = "";
    const out = await loadSnapshotChatConfig(snap(fullSnapshot), async (_url, init) => {
      sent = String(init.body);
      return reply(importedFields)();
    });
    expect(sent).not.toContain("[redacted:");
    expect(JSON.stringify(out?.config)).not.toContain("[redacted:");
    expect(out?.defaulted.map((d) => d.field)).toEqual(["MCP secrets"]);
  });

  it("even a marker the server echoes back is removed from the chat config", () => {
    const out = chatConfigFromImportedSnapshot(snap(fullSnapshot), {
      format: "agent-config",
      fields: { ...importedFields, workspace: "/srv/[redacted:X]" },
      unmatchedMcpServers: [],
    });
    expect(JSON.stringify(out.config)).not.toContain("[redacted:");
  });

  it("a snapshot without a field defaults it and keeps no builder default in its place", async () => {
    const out = await loadSnapshotChatConfig(
      snap({ name: "min", provider: "ollama", model: "qwen3:4b" }),
      reply({ agentName: "min", provider: "ollama", model: "qwen3:4b" }),
    );
    expect(out?.inherited).toEqual(["provider", "model"]);
    expect(out?.defaulted.map((d) => d.field)).toEqual(["iterations", "strategy", "tools", "memory", "persona", "prompt", "guardrails", "MCP", "workspace"]);
    for (const k of ["maxIterations", "strategy", "tools", "memory", "persona", "systemPrompt", "guardrails", "mcpServerIds", "workspace"]) {
      expect(k in (out?.config ?? {})).toBe(false);
    }
  });

  it("a truncated snapshot defaults the dropped fields and says the snapshot was trimmed", async () => {
    const trimmed = { name: "ops-bot", provider: "anthropic", model: "claude-sonnet-4", memory: { tier: "enhanced" } };
    const out = await loadSnapshotChatConfig(
      snap(trimmed, true),
      reply({ agentName: "ops-bot", provider: "anthropic", model: "claude-sonnet-4", memory: importedFields.memory }),
    );
    expect(out?.inherited).toContain("memory");
    const prompt = out?.defaulted.find((d) => d.field === "prompt");
    expect(prompt?.reason).toContain("trimmed");
    expect(out?.defaulted.map((d) => d.field)).toContain("MCP");
    expect(out?.config.systemPrompt).toBeUndefined();
    expect(out?.config.mcpServerIds).toBeUndefined();
  });

  it("an MCP server not saved in Cortex is listed as defaulted, not attached", async () => {
    const out = await loadSnapshotChatConfig(snap(fullSnapshot), reply({ ...importedFields, mcpServerIds: [] }, ["github"]));
    expect(out?.inherited).not.toContain("MCP");
    expect(out?.defaulted.find((d) => d.field === "MCP")?.reason).toContain("github");
  });

  it("resolves undefined when the server cannot read the snapshot", async () => {
    const bad = async () => new Response(JSON.stringify({ error: "nope" }), { status: 422 });
    expect(await loadSnapshotChatConfig(snap(fullSnapshot), bad)).toBeUndefined();
  });
});

describe("runToChatSession with a config snapshot", () => {
  it("builds the chat from the snapshot config and reports it; the toast is title-only when nothing defaulted", async () => {
    const snapshotChat = await loadSnapshotChatConfig(snap({ ...fullSnapshot, mcpServers: [{ name: "github", transport: "stdio" }] }), reply(importedFields));
    const plan = runToChatSession({ runId: "r1", title: "t", task: "Q", answer: "A", snapshotChat, startedConfig: { builder: { provider: "ollama" } } });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body).toMatchObject({ provider: "anthropic", runId: "r1" });
    expect(plan.report.source).toBe("snapshot");
    // Unconfirmed: terminal, workspace, MCP and prompt stay out of the body and are named as not carried over.
    for (const k of ["systemPrompt", "terminalTools", "workspace", "mcpServerIds", "confirmExternalRunCapabilities"]) expect(plan.body[k]).toBeUndefined();
    expect(plan.withheld).toEqual(["terminal", "workspace", "MCP servers", "system prompt", "other settings"]);
    expect(plan.report.defaulted.map((d) => d.field)).toEqual(["terminal", "workspace", "MCP servers", "system prompt", "other settings"]);
    expect(plan.report.inherited).not.toContain("workspace");
  });

  it("after the user confirms, the withheld groups join the body with the confirm flag the server checks", async () => {
    const snapshotChat = await loadSnapshotChatConfig(snap({ ...fullSnapshot, mcpServers: [{ name: "github", transport: "stdio" }] }), reply(importedFields));
    const plan = runToChatSession({ runId: "r1", title: "t", task: "Q", answer: "A", snapshotChat, grantExternalCapabilities: true });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body).toMatchObject({ systemPrompt: "You are the ops bot.", terminalTools: true, workspace: "/srv/ops", mcpServerIds: ["mcp-1"], confirmExternalRunCapabilities: true });
    expect(plan.withheld).toEqual([]);
    expect(plan.report.defaulted).toEqual([]);
    expect(chatConfigNotice(plan.report)).toEqual({ title: "Chat opened with this run's config" });
  });

  it("a run without a snapshot behaves as before (run-started summary)", () => {
    const plan = runToChatSession({ runId: "r1", title: "t", startedConfig: { builder: { provider: "ollama", model: "m", maxIterations: 5 } } });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.report.source).toBe("run-started");
    expect(plan.body).toMatchObject({ provider: "ollama", model: "m", maxIterations: 5 });
  });

  it("the toast body stays short when many fields were kept", () => {
    const notice = chatConfigNotice({
      source: "snapshot",
      inherited: ["provider", "model", "iterations", "strategy", "tools", "memory", "persona", "prompt", "workspace"],
      defaulted: [{ field: "guardrails", reason: "r" }, { field: "MCP secrets", reason: "r" }],
    });
    expect(notice.message).toBe("Defaults: guardrails, MCP secrets.");
  });
});
