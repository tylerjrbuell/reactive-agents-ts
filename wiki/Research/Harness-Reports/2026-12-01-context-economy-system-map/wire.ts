// Rebuild each arm's per-tool wire chars (compact + full) for the A/B fixture tools.
// Usage: bun wire.ts <arm> > wire-<arm>.json
import { readFileSync } from "node:fs";
const arm = process.argv[2]!;
const A = `${process.env.HOME}/.cache/ra-ablation-csf/${arm}`;
const R = `${A}/packages/reasoning/src/kernel/capabilities`;
const { buildWireParameterSchema } = await import(`${R}/reason/wire-parameter-schema.ts`);
const { compactToolDescription } = await import(`${R}/attend/tool-formatting.ts`);
const { sanitizeToolName } = await import(`${R}/attend/context-utils.ts`);
const tools = await import(`${A}/packages/tools/src/index.ts`);

const norm = (t: unknown) => (t === "integer" ? "number" : ["string", "number", "boolean", "object", "array"].includes(String(t)) ? String(t) : "string");
const fx = JSON.parse(readFileSync(`${A}/packages/benchmarks/src/context-starvation/notion-tools.json`, "utf8")).tools as { name: string; description: string; inputSchema: Record<string, unknown> }[];

type K = { name: string; description: string; parameters: unknown[] };
const kernel: K[] = [];
for (const t of fx) {
  let parameters: unknown[];
  if (arm === "on") parameters = tools.mcpInputSchemaToParameters(t.inputSchema);
  else {
    parameters = [];
    const props = (t.inputSchema?.properties ?? {}) as Record<string, { type?: string; description?: string }>;
    const req = (t.inputSchema?.required ?? []) as string[];
    for (const [name, p] of Object.entries(props)) parameters.push({ name, type: norm(p.type), description: p.description ?? "", required: req.includes(name) });
  }
  kernel.push({ name: `notion/${t.name}`, description: `[notion/${t.name}] ${t.description}`, parameters });
}
kernel.push({ name: "coin-price", description: "Get the current USD price, 24h/7d/30d change, market cap and volume for one or more crypto symbols.", parameters: [{ name: "coins", type: "array", description: "", required: true, items: { type: "string" } }, { name: "currency", type: "string", description: "", required: false }] });
kernel.push({ name: "market-search", description: "Search recent market news and analysis on the web. Returns ranked results with snippets.", parameters: [{ name: "query", type: "string", description: "", required: true }, { name: "maxResults", type: "number", description: "", required: false }] });
for (const rec of [tools.recallTool, tools.discoverToolsTool]) {
  if (rec) kernel.push({ name: rec.name, description: rec.description, parameters: [...(rec.parameters ?? [])] });
}

const wire = (ts: K, compact: boolean) => ({
  name: sanitizeToolName(ts.name),
  description: compact ? compactToolDescription(ts as never, "none") : ts.description,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries((ts.parameters as { name: string }[]).map((p) => [p.name, buildWireParameterSchema(p as never, compact)])),
    required: (ts.parameters as { name: string; required?: boolean }[]).filter((p) => p.required).map((p) => p.name),
  },
});
const out: Record<string, { compact: number; full: number }> = {};
for (const k of kernel) out[sanitizeToolName(k.name)] = { compact: JSON.stringify(wire(k, true)).length, full: JSON.stringify(wire(k, false)).length };
console.log(JSON.stringify(out));
