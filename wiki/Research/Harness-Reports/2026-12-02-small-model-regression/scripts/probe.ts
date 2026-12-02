/**
 * probe.ts: small-model Cortex-chat mirror probe (2026-12-02 regression report).
 *
 * Drives `agent.session().chat()` (the path Cortex chat uses) with an AgentConfig
 * that mirrors the failing Cortex session (reactive strategy, 16 iterations,
 * temperature 0.7, the Cortex tool-chat persona, recall + todo meta tools,
 * durable runs off), local Ollama only, no external writes:
 *   - crypto-price / web-search: local tools with canned results (no network)
 *   - notion: the local mock MCP server (mock-notion-mcp.ts) serving the real
 *     recorded Notion schemas, validating like the real server
 *   - save-page: a simple flat write tool (control)
 *
 * Arms (tool surface x disclosure):
 *   mcp-discover    Cortex mirror: notion-create-pages only, disclosure "discover"
 *   mcp-auto        same, disclosure unset (tier default; "auto" on local)
 *   mcp-catalog     all 77 Notion tools permitted, disclosure unset
 *   simple-discover save-page (flat schema), disclosure "discover"
 *   simple-auto     save-page, disclosure unset
 *   plan-mcp-auto   mcp-auto with the turn in plan posture
 *   notools         no tools; prices given in the prompt, answer only
 *
 * Must run from the clean worktree so @reactive-agents/* resolve to its src:
 *   cp probe.ts <worktree>/.probe/ && timeout 590 bun <worktree>/.probe/probe.ts \
 *     --arm mcp-auto --model gemma4:e4b --n 1 --out <results dir>
 * Appends one JSON line per run to <out>/results.jsonl; traces go to <out>/traces.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { agentConfigToBuilder, type AgentConfig } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";

const argv = process.argv.slice(2);
const opt = (k: string, d?: string): string => {
  const i = argv.indexOf(`--${k}`);
  const v = i >= 0 ? argv[i + 1] : d;
  if (v === undefined) throw new Error(`missing --${k}`);
  return v;
};
const arm = opt("arm");
const model = opt("model");
const n = Number(opt("n", "1"));
const out = opt("out");
// Default: mock-notion-mcp.ts copied next to this script (pass --mock <path> otherwise).
const mockServer = opt("mock", join(import.meta.dir, "mock-notion-mcp.ts"));
const label = opt("label", "head");
// Provider for the frontier check (2026-12-02 round 2): "gemini" or "openai" read their key from .env.
const provider = opt("provider", "ollama");
mkdirSync(join(out, "traces"), { recursive: true });
mkdirSync(join(out, "mock-logs"), { recursive: true });

const TASK_NOTION =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a notion page with the markdown report";
const TASK_SIMPLE =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then save the markdown report as a page";
const TASK_NOTION_TITLE =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a new Notion page and add the report to it with a Proper title. Lastly verify the report before ending.";
const TASK_SIMPLE_TITLE =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then save the report as a new page with a Proper title. Lastly verify the report before ending.";
const TASK_NOTOOLS =
  "Current prices: BTC $59,755 (+3.4% 24h), XRP $0.944 (+2.6%), ETH $1,660.83 (+3.0%), XLM $0.1227 (-1.3%). Write a short markdown market report on these four currencies with a price table and one trend note each.";

const PRICES: Record<string, number> = { BTC: 59755, XRP: 0.944229, ETH: 1660.83, XLM: 0.122746 };
const NAMES: Record<string, string> = { BTC: "Bitcoin", XRP: "XRP", ETH: "Ethereum", XLM: "Stellar" };

const cryptoPrice = defineTool({
  name: "crypto-price",
  description: "Get current cryptocurrency prices from CoinGecko's free public API.",
  input: Schema.Struct({ coins: Schema.Array(Schema.String), currency: Schema.optional(Schema.String) }),
  handler: async (args) => ({
    prices: args.coins.map((c) => {
      const sym = c.toUpperCase().replace(/[^A-Z]/g, "");
      return { symbol: sym, name: NAMES[sym] ?? sym, price: PRICES[sym] ?? null, currency: "usd" };
    }),
    currency: "usd",
    source: "coingecko",
  }),
});

const trendFor = (q: string): string => {
  const hit = Object.keys(NAMES).find((k) => q.toUpperCase().includes(k) || q.toLowerCase().includes(NAMES[k]!.toLowerCase()));
  const coin = hit ?? "BTC";
  const name = NAMES[coin]!;
  return [
    `1. ${name} price outlook for December: recovery or more downside?: https://example.com/markets/${coin.toLowerCase()}-outlook`,
    `# ${name} price outlook. ${name} (${coin}) rallied about 3% over the last 24 hours after a weekend selloff. Analysts point to ETF flows and macro data as the near-term drivers; the 7-day trend is flat to slightly up, while the 30-day trend is down about 5%.`,
    `2. ${coin}/USD live chart and market cap: https://example.com/coins/${coin.toLowerCase()}`,
    `| 1h | 24h | 7d | 30d |\n|---|---|---|---|\n| 0.1% | 2.6% | 4.7% | -5.1% |`,
    `3. ${name} weekly technical analysis: https://example.com/ta/${coin.toLowerCase()}`,
    `Support holds near recent lows; resistance sits about 8% above the current price. Momentum indicators turned neutral after a month of decline.`,
  ].join("\n");
};

const webSearch = defineTool({
  name: "web-search",
  description: "Search the web and return a list of relevant results.",
  input: Schema.Struct({ query: Schema.String, maxResults: Schema.optional(Schema.Number) }),
  handler: async (args) => trendFor(args.query),
});

const savedPages: string[] = [];
const savePage = defineTool({
  name: "save-page",
  description: "Save a page (title plus markdown body) to the workspace. Returns the page id.",
  input: Schema.Struct({ title: Schema.String, markdown: Schema.String }),
  mutatesExternalState: true,
  handler: async (args) => {
    savedPages.push(args.title);
    return { id: `page-${savedPages.length}`, title: args.title, chars: args.markdown.length };
  },
});

const PERSONA = {
  enabled: true,
  role: "Tool-first problem solver",
  tone: "technical",
  instructions:
    "Think step-by-step, then call tools immediately when needed. Avoid repeating the same thought without acting. Prefer clear tool calls with exact schema parameter names.",
  responseStyle: "structured",
} as const;

interface ArmSpec {
  readonly task: string;
  readonly tools: "notion" | "notion-all" | "simple" | "none";
  readonly disclosure?: "discover";
  readonly posture?: "plan";
}
const ARMS: Record<string, ArmSpec> = {
  "mcp-discover": { task: TASK_NOTION, tools: "notion", disclosure: "discover" },
  "mcp-auto": { task: TASK_NOTION, tools: "notion" },
  // mcp-catalog: superseded (no allow-list, lookup tools dropped; see allowed above). Kept for the record.
  "mcp-catalog": { task: TASK_NOTION, tools: "notion-all" },
  "mcp-catalog77": { task: TASK_NOTION, tools: "notion-all" },
  "simple-discover": { task: TASK_SIMPLE, tools: "simple", disclosure: "discover" },
  "simple-auto": { task: TASK_SIMPLE, tools: "simple" },
  "plan-mcp-auto": { task: TASK_NOTION, tools: "notion", posture: "plan" },
  "plan-simple-auto": { task: TASK_SIMPLE, tools: "simple", posture: "plan" },
  notools: { task: TASK_NOTOOLS, tools: "none" },
  // The owner's later Cortex wording (2026-12-01 20:53, auto disclosure): a titled page, then verify.
  "mcp-title-auto": { task: TASK_NOTION_TITLE, tools: "notion" },
  "simple-title-auto": { task: TASK_SIMPLE_TITLE, tools: "simple" },
};
const spec = ARMS[arm];
if (spec === undefined) throw new Error(`unknown arm ${arm}`);

async function one(rep: number): Promise<void> {
  const tag = `${label}__${arm}__${model.replace(/[^a-z0-9.]/gi, "_")}__${rep}__${Date.now()}`;
  const mockLog = join(out, "mock-logs", `${tag}.jsonl`);
  const traceDir = join(out, "traces", tag);
  savedPages.length = 0;
  const notionTools = spec.tools === "notion" ? "notion-create-pages" : undefined;
  const allowed =
    spec.tools === "notion"
      ? ["crypto-price", "web-search", "notion/notion-create-pages"]
      : spec.tools === "notion-all"
        ? [
            "crypto-price",
            "web-search",
            // Every recorded Notion tool, explicitly (Cortex always sends allowedNames). Without an
            // allow-list, host tools named like a builtin (crypto-price, web-search) are dropped
            // while builtins are off: the first mcp-catalog cells (2026-12-02) ran with no lookup tool.
            ...(JSON.parse(readFileSync(join(mockServer, "..", "..", "fixtures", "notion-tools.json"), "utf8")) as { tool_name: string }[]).map(
              (t) => t.tool_name,
            ),
          ]
        : spec.tools === "simple"
          ? ["crypto-price", "web-search", "save-page"]
          : undefined;
  const config: AgentConfig = {
    name: `probe-${arm}`,
    provider,
    model,
    temperature: 0.7,
    persona: PERSONA,
    reasoning: { defaultStrategy: "reactive", enableStrategySwitching: false },
    execution: { maxIterations: 16 },
    metaTools: spec.tools === "none" ? false : { recall: true, todo: true, brief: false, find: false, pulse: false },
    ...(spec.tools === "none"
      ? {}
      : {
          tools: {
            ...(allowed ? { allowedTools: allowed } : {}),
            ...(spec.disclosure ? { disclosure: spec.disclosure } : {}),
          },
        }),
    ...(spec.tools === "notion" || spec.tools === "notion-all"
      ? {
          mcpServers: [
            {
              name: "notion",
              transport: "stdio" as const,
              command: "bun",
              args: [mockServer],
              env: { MOCK_LOG: mockLog, ...(notionTools ? { MOCK_NOTION_TOOLS: notionTools } : {}) },
            },
          ],
        }
      : {}),
  } as AgentConfig;
  let b = await agentConfigToBuilder(config);
  if (spec.tools !== "none") {
    b = b.withTools({ tools: spec.tools === "simple" ? [cryptoPrice, webSearch, savePage] : [cryptoPrice, webSearch] });
  }
  b = b.withTracing({ dir: traceDir }).withTimeout(400_000);
  const t0 = Date.now();
  let row: Record<string, unknown>;
  try {
    const agent = await b.build();
    const session = agent.session({ persist: false, origin: "cortex-chat" });
    const reply = await session.chat(spec.task, spec.posture ? { posture: spec.posture } : {});
    const calls = existsSync(mockLog)
      ? readFileSync(mockLog, "utf8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as { name: string; ok: boolean; message?: string })
      : [];
    const writeAttempts = spec.tools === "simple" ? savedPages.length : calls.filter((c) => c.name === "notion-create-pages").length;
    const writeOk = spec.tools === "simple" ? savedPages.length > 0 : calls.some((c) => c.name === "notion-create-pages" && c.ok);
    row = {
      label, arm, model, rep, tag,
      ms: Date.now() - t0,
      failed: reply.failed ?? false,
      status: reply.status,
      error: reply.error?.slice(0, 200),
      steps: reply.steps,
      tokens: reply.tokens,
      toolsUsed: reply.toolsUsed,
      loopStop: reply.loopStop ? { reason: (reply.loopStop as { reason?: string }).reason } : undefined,
      outstanding: reply.outstandingCriteria,
      writeAttempts,
      writeOk,
      mockErrors: calls.filter((c) => !c.ok).map((c) => `${c.name}: ${(c.message ?? "").slice(0, 160)}`),
      mockCalls: calls.map((c) => c.name),
      answerChars: reply.message.length,
      answerHead: reply.message.slice(0, 160),
    };
    await agent.dispose?.();
  } catch (e) {
    row = { label, arm, model, rep, tag, ms: Date.now() - t0, crashed: true, error: String(e).slice(0, 400) };
  }
  appendFileSync(join(out, "results.jsonl"), `${JSON.stringify(row)}\n`);
  console.log(JSON.stringify(row).slice(0, 600));
}

for (let i = 0; i < n; i++) await one(i);
process.exit(0);
