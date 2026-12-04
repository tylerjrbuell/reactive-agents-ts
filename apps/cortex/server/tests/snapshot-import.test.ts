/**
 * "Continue in chat" reads a run's `config.snapshot` through the agent file import
 * (`importCortexAgentFile`). A snapshot is an AgentConfig with secrets redacted and
 * the UI removes the `[redacted:` strings first; the import must still read it,
 * attach a saved MCP server by name, and never turn a marker into a value.
 *
 * Run: bun run repo test apps/cortex/server/tests/snapshot-import.test.ts
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { importCortexAgentFile } from "../services/cortex-agent-file.js";

/** The UI (`stripRedactionMarkers`) sends the snapshot without its marker strings; the one marker here is an env value. */
const withoutMarkers = (s: typeof snapshot) => ({
  ...s,
  mcpServers: s.mcpServers.map(({ env: _env, ...rest }: { env?: unknown; name: string; transport: string; command: string }) => rest),
});

const snapshot = {
  name: "run",
  provider: "anthropic",
  model: "claude-sonnet-4",
  systemPrompt: "You are the ops bot.",
  persona: { name: "Ops", role: "SRE" },
  reasoning: { defaultStrategy: "plan-execute-reflect" },
  execution: { maxIterations: 14 },
  memory: { tier: "enhanced" },
  guardrails: { injection: true },
  tools: { allowedTools: ["web-search"], terminal: true, workspace: "/srv/ops" },
  mcpServers: [
    { name: "github", transport: "stdio", command: "gh-mcp", env: { TOKEN: "[redacted:TOKEN]" } },
    { name: "unsaved", transport: "stdio", command: "x" },
  ],
};

describe("a run config snapshot read by the agent file import", () => {
  it("maps tools, memory, persona, prompt, guardrails and workspace, attaches a saved MCP server by name and carries no marker", async () => {
    const text = JSON.stringify(withoutMarkers(snapshot));
    const out = await Effect.runPromise(importCortexAgentFile(text, [{ id: "mcp-1", name: "github" }]));
    expect(out.fields).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-4",
      systemPrompt: "You are the ops bot.",
      strategy: "plan-execute-reflect",
      maxIterations: 14,
      workspace: "/srv/ops",
      mcpServerIds: ["mcp-1"],
    });
    expect(out.fields.persona).toMatchObject({ enabled: true, name: "Ops" });
    expect(out.fields.memory).toBeDefined();
    expect(out.fields.guardrails).toMatchObject({ injection: true });
    expect(out.unmatchedMcpServers).toEqual(["unsaved"]);
    expect(JSON.stringify(out)).not.toContain("[redacted:");
  });
});
