import { Effect } from "effect";
import { providerFetch } from "@reactive-agents/llm-provider";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError, toToolError } from "../errors.js";

const COINGECKO_RETRY_ATTEMPTS = 3;
const COINGECKO_RETRY_BASE_MS = 2_000;
const CACHE_TTL_MS = 60_000;

let retryBaseMs = COINGECKO_RETRY_BASE_MS;

// Module-level price cache — keyed by currency. One bulk fetch populates all coins.
const priceCache = new Map<string, { data: Record<string, number>; fetchedAt: number }>();
// The bulk fetch in flight per currency, so concurrent calls (a parallel tool
// batch) share one CoinGecko request instead of each missing the cache.
const inFlight = new Map<string, Promise<Record<string, number>>>();

/** Exported for tests only — clears the price cache between test cases. */
export function clearPriceCache(): void { priceCache.clear(); inFlight.clear(); }
/** Exported for tests only — override the retry base delay (use 0 to skip waits). */
export function setRetryBaseMs(ms: number): void { retryBaseMs = ms; }

async function geckoFetchWithRetry(url: string): Promise<Response> {
  let last: Response | undefined;
  for (let attempt = 0; attempt < COINGECKO_RETRY_ATTEMPTS; attempt++) {
    const response = await providerFetch(url, { headers: { Accept: "application/json" } });
    if (response.status !== 429) return response;
    last = response;
    if (attempt < COINGECKO_RETRY_ATTEMPTS - 1) {
      await new Promise<void>((r) => setTimeout(r, retryBaseMs * Math.pow(2, attempt)));
    }
  }
  return last!;
}

/**
 * Fetch prices for ALL known coins in one CoinGecko call and cache them.
 * Subsequent calls within CACHE_TTL_MS return immediately from cache, and
 * calls made while the fetch is still in flight wait for that same fetch.
 */
async function getPricesFromCache(currency: string): Promise<Record<string, number>> {
  const cached = priceCache.get(currency);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const pending = inFlight.get(currency);
  if (pending) return pending;

  const request: Promise<Record<string, number>> = fetchPrices(currency).finally(() => {
    if (inFlight.get(currency) === request) inFlight.delete(currency);
  });
  inFlight.set(currency, request);
  return request;
}

async function fetchPrices(currency: string): Promise<Record<string, number>> {
  const allIds = [...new Set(Object.values(COIN_MAP).map((c) => c.id))].join(",");
  const url = new URL("https://api.coingecko.com/api/v3/simple/price");
  url.searchParams.set("ids", allIds);
  url.searchParams.set("vs_currencies", currency);

  const response = await geckoFetchWithRetry(url.toString());
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`CoinGecko returned HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  const raw = (await response.json()) as Record<string, Record<string, number>>;
  const flat: Record<string, number> = {};
  for (const [id, vals] of Object.entries(raw)) {
    if (typeof vals[currency] === "number") flat[id] = vals[currency];
  }

  priceCache.set(currency, { data: flat, fetchedAt: Date.now() });
  return flat;
}

// CoinGecko IDs for common coins — symbol → { id, name }
const COIN_MAP: Record<string, { id: string; name: string }> = {
  BTC: { id: "bitcoin", name: "Bitcoin" },
  ETH: { id: "ethereum", name: "Ethereum" },
  XRP: { id: "ripple", name: "XRP" },
  XLM: { id: "stellar", name: "Stellar" },
  SOL: { id: "solana", name: "Solana" },
  ADA: { id: "cardano", name: "Cardano" },
  DOGE: { id: "dogecoin", name: "Dogecoin" },
  DOT: { id: "polkadot", name: "Polkadot" },
  AVAX: { id: "avalanche-2", name: "Avalanche" },
  MATIC: { id: "matic-network", name: "Polygon" },
  POL: { id: "matic-network", name: "Polygon" },
  LINK: { id: "chainlink", name: "Chainlink" },
  LTC: { id: "litecoin", name: "Litecoin" },
  BCH: { id: "bitcoin-cash", name: "Bitcoin Cash" },
  UNI: { id: "uniswap", name: "Uniswap" },
  ATOM: { id: "cosmos", name: "Cosmos" },
  NEAR: { id: "near", name: "NEAR Protocol" },
  ARB: { id: "arbitrum", name: "Arbitrum" },
  OP: { id: "optimism", name: "Optimism" },
  SUI: { id: "sui", name: "Sui" },
  APT: { id: "aptos", name: "Aptos" },
  TRX: { id: "tron", name: "TRON" },
  TON: { id: "the-open-network", name: "Toncoin" },
  SHIB: { id: "shiba-inu", name: "Shiba Inu" },
  PEPE: { id: "pepe", name: "Pepe" },
  FIL: { id: "filecoin", name: "Filecoin" },
  ICP: { id: "internet-computer", name: "Internet Computer" },
  VET: { id: "vechain", name: "VeChain" },
  ALGO: { id: "algorand", name: "Algorand" },
  HBAR: { id: "hedera-hashgraph", name: "Hedera" },
  // Majors / stablecoins
  BNB: { id: "binancecoin", name: "BNB" },
  USDT: { id: "tether", name: "Tether" },
  USDC: { id: "usd-coin", name: "USD Coin" },
  XMR: { id: "monero", name: "Monero" },
  XNO: { id: "nano", name: "Nano" },
  // Nano's ticker before the 2021 move to XNO; Kraken and many feeds still use NANO (and XRB before that).
  NANO: { id: "nano", name: "Nano" },
  XRB: { id: "nano", name: "Nano" },
  ETC: { id: "ethereum-classic", name: "Ethereum Classic" },
  AAVE: { id: "aave", name: "Aave" },
  MKR: { id: "maker", name: "Maker" },
  CRO: { id: "crypto-com-chain", name: "Cronos" },
  // Meme / long-tail (the reported BONK gap + frequently-asked peers)
  BONK: { id: "bonk", name: "Bonk" },
  WIF: { id: "dogwifcoin", name: "dogwifhat" },
  FLOKI: { id: "floki", name: "FLOKI" },
  // Newer L1/L2 + ecosystem coins
  INJ: { id: "injective-protocol", name: "Injective" },
  SEI: { id: "sei-network", name: "Sei" },
  TIA: { id: "celestia", name: "Celestia" },
  WLD: { id: "worldcoin-wld", name: "Worldcoin" },
  FET: { id: "fetch-ai", name: "Fetch.ai" },
  JUP: { id: "jupiter-exchange-solana", name: "Jupiter" },
  ONDO: { id: "ondo-finance", name: "Ondo" },
  // Gaming / metaverse
  SAND: { id: "the-sandbox", name: "The Sandbox" },
  MANA: { id: "decentraland", name: "Decentraland" },
  AXS: { id: "axie-infinity", name: "Axie Infinity" },
  GALA: { id: "gala", name: "Gala" },
  // Infra
  GRT: { id: "the-graph", name: "The Graph" },
  IMX: { id: "immutable-x", name: "Immutable" },
  STX: { id: "blockstack", name: "Stacks" },
};

export type CryptoPriceRow = {
  readonly symbol: string;
  readonly name: string;
  readonly price: number | null;
  readonly currency: string;
  readonly notFound?: true;
};

export type CryptoPriceResult = {
  readonly prices: ReadonlyArray<CryptoPriceRow>;
  readonly currency: string;
  readonly source: "coingecko";
};

export const cryptoPriceTool: ToolDefinition = {
  name: "crypto-price",
  description:
    "Get current cryptocurrency prices from CoinGecko's free public API. No API key required. " +
    "IMPORTANT: Pass ALL coins you need in ONE call — do not call this tool multiple times for different coins. " +
    "Supported symbols: BTC, ETH, XRP, XLM, SOL, ADA, DOGE, DOT, AVAX, MATIC (also POL), LINK, LTC, " +
    "BCH, UNI, ATOM, NEAR, ARB, OP, SUI, APT, TRX, TON, SHIB, PEPE, FIL, ICP, VET, ALGO, HBAR, " +
    "BNB, USDT, USDC, XMR, XNO (also NANO, XRB), ETC, AAVE, MKR, CRO, BONK, WIF, FLOKI, INJ, SEI, TIA, WLD, FET, JUP, " +
    "ONDO, SAND, MANA, AXS, GALA, GRT, IMX, STX. Symbols are case-insensitive. " +
    "Use this instead of web-search when you need crypto prices.",
  parameters: [
    {
      name: "coins",
      type: "array",
      items: { type: "string" },
      description:
        "Array of coin symbols to fetch in one request, e.g. [\"BTC\", \"ETH\", \"XRP\", \"XLM\"]. " +
        "Always batch multiple coins into a single call. Case-insensitive.",
      required: true,
    },
    {
      name: "currency",
      type: "string",
      description: "Quote currency. Default: \"usd\". Also supports: eur, gbp, jpy, btc, eth.",
      required: false,
      default: "usd",
    },
  ],
  returnType:
    "{ prices: Array<{ symbol: string, name: string, price: number | null }> }",
  category: "data",
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
  mutatesExternalState: false,
  source: "builtin",
  produces: "data",
};

export const cryptoPriceHandler = (
  args: Record<string, unknown>,
): Effect.Effect<CryptoPriceResult, ToolExecutionError> =>
  Effect.tryPromise({
    try: async () => {
      // A bare string, or a list whose element is "BTC,ETH" (a lone string the
      // healer wrapped), is split into symbols; symbols never contain spaces/commas.
      const rawCoins = (Array.isArray(args.coins) ? args.coins : [args.coins])
        .flatMap((c) => String(c).split(/[,\s]+/))
        .filter(Boolean);
      // A blank currency ("" or whitespace, common for an optional param) means
      // the default; sending it to CoinGecko would return no price for any coin.
      const currency =
        (typeof args.currency === "string" ? args.currency.trim().toLowerCase() : "") || "usd";

      const requested = rawCoins.map((c) => c.toUpperCase().trim());
      const known = requested.filter((sym) => sym in COIN_MAP);
      const unknown = requested.filter((sym) => !(sym in COIN_MAP));

      const geckoData = known.length > 0 ? await getPricesFromCache(currency) : {};

      const prices: CryptoPriceRow[] = [
        ...requested
          .filter((sym) => sym in COIN_MAP)
          .map((sym) => {
            const info = COIN_MAP[sym]!;
            const price = geckoData[info.id] ?? null;
            return { symbol: sym, name: info.name, price, currency };
          }),
        ...unknown.map((sym) => ({
          symbol: sym,
          name: sym,
          price: null as null,
          currency,
          notFound: true as const,
        })),
      ];

      return { prices, currency, source: "coingecko" as const };
    },
    catch: toToolError("crypto-price", "Crypto price lookup"),
  });
