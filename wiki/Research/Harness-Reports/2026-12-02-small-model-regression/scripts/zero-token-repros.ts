/**
 * zero-token-repros.ts: scripted (test provider, no model tokens) repros for the
 * release-blocking failure classes in the 2026-12-02 small-model report. Each
 * prints RED (defect present) or GREEN. Owning wardens turn these into pinned
 * tests before fixing.
 *
 *   R1 requested write never disclosed: disclosure "discover", the task names a
 *      Notion page write, the model answers in text. The exit gate demands
 *      `notion/notion-create-pages` (open-work, evidence basis) while the tool
 *      surface never ships it. RED when the gate blocks on a tool that was never
 *      on the wire.
 *   R2 plan posture blocked by the requested write: a plan-posture chat turn
 *      records todo rows and presents the plan. RED when the run fails (the
 *      exit gate demands the write the posture forbids).
 *   R3 harness rejection booked as a failed tool "system": RED when a harness
 *      signal tells the model to retry a tool named "system".
 *
 * Run from a worktree: bun <worktree>/.probe/zero-token-repros.ts <scratch dir>
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { agentConfigToBuilder, type AgentConfig } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";

const scratch = process.argv[2] ?? "/tmp/zero-token-repros";
// mock-notion-mcp.ts copied next to this script, or RA_MOCK_NOTION=<path>.
const mock = process.env.RA_MOCK_NOTION ?? join(import.meta.dir, "mock-notion-mcp.ts");
const TASK =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a notion page with the markdown report";

// Host tool names must not collide with builtins (crypto-price, web-search are builtins).
const coinQuote = defineTool({
  name: "coin-quote",
  description: "Get current cryptocurrency prices.",
  input: Schema.Struct({ coins: Schema.Array(Schema.String) }),
  handler: async () => ({ prices: [{ symbol: "BTC", price: 59755 }] }),
});

interface TraceEvent {
  readonly kind?: string;
  readonly visible?: readonly string[];
  readonly toolSchemaNames?: readonly string[];
  readonly guard?: string;
  readonly outcome?: string;
  readonly metadata?: { readonly outstanding?: readonly string[] };
  readonly content?: string;
  readonly contentPreview?: string;
  readonly status?: string;
}

const readTrace = (dir: string): TraceEvent[] => {
  const f = readdirSync(dir).find((x) => x.endsWith(".jsonl") && x !== "llm-direct.jsonl");
  if (f === undefined) return [];
  return readFileSync(join(dir, f), "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as TraceEvent);
};

const baseConfig = (disclosure: "discover" | undefined): AgentConfig =>
  ({
    name: "zt-repro",
    provider: "test",
    model: "test",
    reasoning: { defaultStrategy: "reactive", enableStrategySwitching: false },
    execution: { maxIterations: 10 },
    metaTools: { recall: true, todo: true },
    tools: { allowedTools: ["coin-quote", "notion/notion-create-pages"], ...(disclosure ? { disclosure } : {}) },
    mcpServers: [{ name: "notion", transport: "stdio", command: "bun", args: [mock], env: { MOCK_NOTION_TOOLS: "notion-create-pages" } }],
  }) as AgentConfig;

const answer = "## Crypto report\n\n| Coin | Price |\n|---|---|\n| BTC | $59,755 |\n\nBTC rallied 3% in 24h.";

// R1 + R3: discover mode, model fetches a price then answers in text four times.
{
  const dir = join(scratch, "r1");
  const agent = await (await agentConfigToBuilder(baseConfig("discover")))
    .withTools({ tools: [coinQuote] })
    .withTestScenario([
      { toolCall: { name: "discover-tools", args: { query: "crypto price" } } },
      { toolCall: { name: "coin-quote", args: { coins: ["BTC"] } } },
      { text: answer },
      { text: answer },
      { text: answer },
      { text: answer },
      { text: answer },
    ])
    .withTracing({ dir })
    .build();
  const r = await agent.run(TASK);
  await agent.dispose?.();
  const ev = readTrace(dir);
  const demanded = ev.some(
    (e) => e.kind === "guard-fired" && e.guard === "exit_gate" && (e.metadata?.outstanding ?? []).some((o) => o.includes("notion-create-pages")),
  );
  const everOnWire = ev.some(
    (e) => e.kind === "llm-exchange" && (e.toolSchemaNames ?? []).some((n) => n.includes("notion-create-pages")),
  );
  console.log(`R1 requested-write-undisclosed: ${demanded && !everOnWire ? "RED" : "GREEN"} (gateDemandsWrite=${demanded} writeEverOnWire=${everOnWire} success=${r.success})`);
  const retrySystem = ev.some(
    (e) => e.kind === "harness-signal-injected" && /\(system\)|Retry system/.test(`${e.contentPreview ?? ""}${e.content ?? ""}`),
  );
  console.log(`R3 system-pseudo-tool-retry: ${retrySystem ? "RED" : "GREEN"}`);
}

// R2: plan posture chat turn.
{
  const dir = join(scratch, "r2");
  const agent = await (await agentConfigToBuilder(baseConfig(undefined)))
    .withTools({ tools: [coinQuote] })
    .withTestScenario([
      {
        toolCall: {
          name: "todo",
          args: { action: "add", items: ["Get prices with coin-quote", "Write the markdown report", "Create the Notion page with notion/notion-create-pages"] },
        },
      },
      { text: "Plan:\n1. Get prices with coin-quote\n2. Write the markdown report\n3. Create the Notion page with notion/notion-create-pages" },
      { text: "Plan:\n1. Get prices with coin-quote\n2. Write the markdown report\n3. Create the Notion page with notion/notion-create-pages" },
      { text: "Plan:\n1. Get prices with coin-quote\n2. Write the markdown report\n3. Create the Notion page with notion/notion-create-pages" },
      { text: "Plan:\n1. Get prices with coin-quote\n2. Write the markdown report\n3. Create the Notion page with notion/notion-create-pages" },
    ])
    .withTracing({ dir })
    .build();
  const session = agent.session({ persist: false });
  const reply = await session.chat(TASK, { posture: "plan" });
  await agent.dispose?.();
  const ev = readTrace(dir);
  const blocked = ev.filter(
    (e) => e.kind === "guard-fired" && e.guard === "exit_gate" && e.outcome === "block" && (e.metadata?.outstanding ?? []).some((o) => o.includes("requested change")),
  ).length;
  console.log(`R2 plan-posture-blocked-by-write: ${reply.failed === true || blocked > 0 ? "RED" : "GREEN"} (failed=${reply.failed ?? false} gateBlocksOnWrite=${blocked})`);
}
// R4: plan posture, the model records its plan as six one-item `todo add` calls in one
// turn and re-sends the same six each turn. The per-turn mutation cap (3) counts the
// duplicate adds, so rows 4-6 are refused every turn and the plan never completes.
// RED when, after three identical turns, the plan still has fewer than 6 rows.
{
  const dir = join(scratch, "r4");
  const steps = [
    "Get BTC, XRP, ETH and XLM prices using tool: coin-quote",
    "Research Bitcoin market trends using tool: web-search",
    "Research XRP market trends using tool: web-search",
    "Research Ethereum market trends using tool: web-search",
    "Research Stellar market trends using tool: web-search",
    "Create the Notion page with the report using tool: notion/notion-create-pages",
  ];
  const turn = { toolCalls: steps.map((t) => ({ name: "todo", args: { action: "add", text: t } })) };
  const agent = await (await agentConfigToBuilder(baseConfig(undefined)))
    .withTools({ tools: [coinQuote] })
    .withTestScenario([turn, turn, turn, { text: "Plan:\n" + steps.map((s, i) => `${i + 1}. ${s}`).join("\n") }])
    .withTracing({ dir })
    .build();
  const session = agent.session({ persist: false });
  const reply = await session.chat(TASK, { posture: "plan" });
  await agent.dispose?.();
  const ev = readTrace(dir);
  const capped = ev.filter((e) => e.kind === "guard-fired" && e.guard === "plan-todo-churn").length;
  // Plan size = the largest "Todo (d/N done)" any todo result reported.
  let rows = 0;
  for (const e of ev as unknown as { kind?: string; toolName?: string; result?: unknown }[]) {
    if (e.kind !== "tool-call-end" || e.toolName !== "todo") continue;
    const m = /Todo \(\d+\/(\d+) done\)/.exec(String(e.result ?? ""));
    if (m) rows = Math.max(rows, Number(m[1]));
  }
  console.log(`R4 plan-cap-counts-duplicates: ${rows < steps.length ? "RED" : "GREEN"} (planRows=${rows}/${steps.length} churnGuardFires=${capped} failed=${reply.failed ?? false})`);
}
process.exit(0);
