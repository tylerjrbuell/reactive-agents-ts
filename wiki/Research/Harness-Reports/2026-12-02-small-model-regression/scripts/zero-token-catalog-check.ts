/**
 * zero-token-catalog-check.ts: does a host tool passed with `.withTools({ tools })`
 * after `agentConfigToBuilder` reach the permitted catalog when the AgentConfig
 * has `mcpServers` and `tools: {}` (no allowedTools)? Scripted test provider, no
 * model calls. Prints the tool-surface reasons for the host tool per variant.
 *
 * Run from the clean worktree: bun <worktree>/.probe/zero-token-catalog-check.ts <traceDir>
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { agentConfigToBuilder, type AgentConfig } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";

const traceRoot = process.argv[2] ?? "/tmp/zero-token-catalog-check";
// mock-notion-mcp.ts copied next to this script, or RA_MOCK_NOTION=<path>.
const mock = process.env.RA_MOCK_NOTION ?? join(import.meta.dir, "mock-notion-mcp.ts");

const hostTool = defineTool({
  name: "crypto-price",
  description: "Get current cryptocurrency prices.",
  input: Schema.Struct({ coins: Schema.Array(Schema.String) }),
  handler: async () => ({ prices: [] }),
});

const variants: Record<string, Partial<AgentConfig>> = {
  "mcp+tools{}": { tools: {}, mcpServers: [{ name: "notion", transport: "stdio", command: "bun", args: [mock] }] },
  "mcp+noToolsKey": { mcpServers: [{ name: "notion", transport: "stdio", command: "bun", args: [mock] }] },
  "noMcp+tools{}": { tools: {} },
  "noMcp+noToolsKey": {},
  "noMcp+allowed[crypto-price]": { tools: { allowedTools: ["crypto-price"] } },
  "mcp+allowed[crypto-price,notion-create-pages]": {
    tools: { allowedTools: ["crypto-price", "notion/notion-create-pages"] },
    mcpServers: [{ name: "notion", transport: "stdio", command: "bun", args: [mock] }],
  },
};

for (const [name, extra] of Object.entries(variants)) {
  const dir = join(traceRoot, name.replace(/[^a-z0-9]/gi, "_"));
  const config = { name: "zt", provider: "test", model: "test", ...extra } as AgentConfig;
  const b = (await agentConfigToBuilder(config))
    .withTools({ tools: [hostTool] })
    .withTestScenario([{ text: "FINAL ANSWER: done" }])
    .withTracing({ dir });
  const agent = await b.build();
  await agent.run("Get the BTC price");
  await agent.dispose?.();
  const file = readdirSync(dir).find((f) => f.endsWith(".jsonl"));
  let verdict = "no trace";
  if (file !== undefined) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.includes("tool-surface-resolved")) continue;
      const e = JSON.parse(line) as { reasons?: { tool: string; reason: string }[] };
      const r = e.reasons?.find((x) => x.tool === "crypto-price");
      verdict = r ? r.reason : `absent from catalog (${e.reasons?.length ?? 0} tools listed)`;
      break;
    }
  }
  console.log(`${name}: crypto-price -> ${verdict}`);
}
process.exit(0);
