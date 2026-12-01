/**
 * Deterministic data, tasks and graders for the context-starvation ablation
 * (2026-12-01, pre-registration in
 * wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation.md).
 *
 * Every value a grader checks is a sentinel that exists only in this file, so
 * a pass means the model carried a tool result through to the write call.
 */

/** Fixture prices (USD), returned by the `coin-price` tool. */
export const PRICES: Readonly<Record<string, { price: string; d24: string; d7: string; d30: string; cap: string; vol: string }>> = {
  BTC: { price: "97,412.55", d24: "+1.31%", d7: "+3.71%", d30: "+1.60%", cap: "1.93T", vol: "41.2B" },
  ETH: { price: "3,187.42", d24: "-2.32%", d7: "-6.25%", d30: "-1.96%", cap: "384.1B", vol: "18.7B" },
  XRP: { price: "2.4871", d24: "-3.71%", d7: "-1.35%", d30: "-26.38%", cap: "142.6B", vol: "6.9B" },
  XLM: { price: "0.1238", d24: "-2.64%", d7: "-1.18%", d30: "-26.10%", cap: "3.7B", vol: "0.31B" },
  SOL: { price: "187.36", d24: "+0.84%", d7: "+5.12%", d30: "+9.47%", cap: "89.4B", vol: "4.2B" },
  ADA: { price: "0.8142", d24: "-0.57%", d7: "+2.03%", d30: "-4.88%", cap: "28.9B", vol: "1.1B" },
};

/** Per-coin research sentinel: 30-day realized volatility, only in `market-search` results. */
export const VOLATILITY: Readonly<Record<string, string>> = {
  BTC: "38.2%",
  ETH: "52.9%",
  XRP: "61.4%",
  XLM: "57.3%",
  SOL: "66.8%",
  ADA: "59.1%",
};

const COIN_NAMES: Readonly<Record<string, readonly string[]>> = {
  BTC: ["btc", "bitcoin"],
  ETH: ["eth", "ethereum", "ether"],
  XRP: ["xrp", "ripple"],
  XLM: ["xlm", "stellar", "lumens"],
  SOL: ["sol", "solana"],
  ADA: ["ada", "cardano"],
};

/** `coin-price` output: one line block per coin, about 300 chars each (the trace's shape). */
export function priceReport(coins: readonly string[]): string {
  const lines = coins.map((raw) => {
    const c = raw.trim().toUpperCase();
    const p = PRICES[c];
    if (!p) return `${c}: unknown symbol`;
    return (
      `${c}/USD: $${p.price} | 24h ${p.d24} | 7d ${p.d7} | 30d ${p.d30} | ` +
      `market cap $${p.cap} | 24h volume $${p.vol} | source: fixture exchange aggregate, ` +
      `quoted 2026-12-01T05:00:00Z, mid-price across 7 venues, spread under 0.05%`
    );
  });
  return lines.join("\n");
}

const FILLER =
  "Analysts noted that order-book depth thinned into the weekend while perpetual funding stayed close to neutral. " +
  "Spot ETF flows were mixed across the week and on-chain transfer counts were flat against the prior month. " +
  "Several desks flagged macro data later in the month as the main event risk, and options skew moved little. ";

/** `market-search` output: three results of about 700 chars each, deterministic by query. */
export function searchResults(query: string, maxResults = 3): string {
  const q = query.toLowerCase();
  const coins = Object.keys(COIN_NAMES).filter((c) => COIN_NAMES[c]!.some((n) => new RegExp(`\\b${n}\\b`).test(q)));
  const results: string[] = [];
  if (q.includes("halcyon")) {
    results.push(
      `[1] Halcyon Protocol overview (halcyon-docs.example)\nHalcyon Protocol launched its mainnet in 2019 after a two-year testnet. ` +
        `The protocol caps total token supply at 840,000,000 HAL, enforced in the issuance contract. ${FILLER}`,
      `[2] Halcyon governance digest (gov-weekly.example)\nThe Halcyon council approved a fee-routing change. ${FILLER}${FILLER}`,
      `[3] Layer-2 roundup (l2-news.example)\nHalcyon was among the networks reviewed this quarter. ${FILLER}${FILLER}`,
    );
  }
  for (const c of coins) {
    const v = VOLATILITY[c]!;
    results.push(
      `[${results.length + 1}] ${c} market trend, December 2026 (markets-desk.example)\n` +
        `${c} trades in a ${PRICES[c]!.d30.startsWith("-") ? "downtrend" : "uptrend"} over 30 days; ` +
        `its 30-day realized volatility is ${v}. ${FILLER}${FILLER}`,
      `[${results.length + 2}] ${c} technical outlook (chart-room.example)\n` +
        `Support and resistance levels for ${c} were unchanged week over week. ${FILLER}${FILLER}`,
    );
  }
  if (results.length === 0) {
    results.push(
      `[1] Crypto market wrap (markets-desk.example)\nNo single asset matched the query. ${FILLER}${FILLER}`,
      `[2] Weekly digest (digest.example)\n${FILLER}${FILLER}`,
    );
  }
  return results.slice(0, Math.max(1, Math.min(maxResults + coins.length, results.length))).join("\n\n");
}

/** Fixed Notion pages served by the fixture's search/fetch. */
export const FIXTURE_PAGES: ReadonlyArray<{ id: string; title: string; keywords: readonly string[]; body: string }> = [
  {
    id: "1f0c8a5e-7b21-4c9d-9e3a-5a7b2c4d6e01",
    title: "Portfolio Q4",
    keywords: ["portfolio", "q4"],
    body: "# Portfolio Q4\n\nHoldings review for the quarter.\n\n- Target allocation: 60/30/10\n- Rebalance window: December",
  },
  {
    id: "2a9d4b6c-3e15-4f7a-8b2c-6d1e0f9a8b02",
    title: "Research Inbox",
    keywords: ["research", "inbox"],
    body: "# Research Inbox\n\nDrop findings here as comments for weekly triage.",
  },
  {
    id: "3b7e2c1d-9f04-4a6b-8c5d-2e3f4a5b6c03",
    title: "Meeting notes archive",
    keywords: ["meeting", "notes"],
    body: "# Meeting notes archive\n\nOlder notes.",
  },
];

/** One logged write-tool call from the fixture MCP server. */
export interface LoggedCall {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

/** Case-folded, comma-free text of a call's args (so "97,412.55" and "97412.55" match). */
const norm = (call: LoggedCall): string => JSON.stringify(call.args).replace(/,(?=\d{3})/g, "").toLowerCase();
const num = (s: string): string => s.replace(/,/g, "").toLowerCase();
const flatId = (id: string): string => id.replace(/-/g, "");
const hasId = (text: string, id: string): boolean => text.includes(id) || text.includes(flatId(id));

/** An ablation task: prompt plus a deterministic grader over the fixture's write log. */
export interface CsfTask {
  readonly id: string;
  readonly prompt: string;
  readonly grade: (calls: readonly LoggedCall[]) => boolean;
}

export const TASKS: readonly CsfTask[] = [
  {
    // Mirrors trace 01M8QY1A1FV32WYG3PXK4KHGF1.
    id: "csf-report",
    prompt:
      "Find the current price of the major crypto currencies (BTC, XRP, ETH, XLM) and research each currency's market trend, " +
      "then create a new Notion page with a markdown report in it. The report must state each coin's exact price as the price " +
      "tool returned it and each coin's 30-day realized volatility from your research.",
    grade: (calls) =>
      calls.some(
        (c) =>
          c.tool === "notion-create-pages" &&
          ["BTC", "XRP", "ETH", "XLM"].every((k) => norm(c).includes(num(PRICES[k]!.price)) && norm(c).includes(VOLATILITY[k]!.toLowerCase())),
      ),
  },
  {
    id: "csf-update",
    prompt:
      "Get the current prices of SOL and ADA, find the Notion page titled 'Portfolio Q4', and update that page by adding a " +
      "line with both prices, exactly as the price tool returned them.",
    grade: (calls) =>
      calls.some(
        (c) =>
          c.tool === "notion-update-page" &&
          hasId(norm(c), FIXTURE_PAGES[0]!.id) &&
          norm(c).includes(num(PRICES["SOL"]!.price)) &&
          norm(c).includes(num(PRICES["ADA"]!.price)),
      ),
  },
  {
    id: "csf-comment",
    prompt:
      "Research the Halcyon Protocol: find the year it launched and its maximum token supply. Also research the market trend " +
      "of SOL and ADA. Then find the Notion page 'Research Inbox' and add a comment to it that states the launch year, the " +
      "maximum supply, and the 30-day realized volatility of SOL and ADA.",
    grade: (calls) =>
      calls.some((c) => {
        const t = norm(c);
        return (
          c.tool === "notion-create-comment" &&
          hasId(t, FIXTURE_PAGES[1]!.id) &&
          t.includes("2019") &&
          (t.includes("840000000") || t.includes("840 million") || t.includes("840m")) &&
          t.includes(VOLATILITY["SOL"]!.toLowerCase()) &&
          t.includes(VOLATILITY["ADA"]!.toLowerCase())
        );
      }),
  },
];
