import { describe, it, expect, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { cryptoPriceHandler, cryptoPriceTool, clearPriceCache, setRetryBaseMs } from "../../src/skills/crypto-price.js";
import { ToolExecutionError } from "../../src/errors.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearPriceCache();
  setRetryBaseMs(2_000);
});

function mockCoinGecko(prices: Record<string, Record<string, number>>, status = 200) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!href.includes("api.coingecko.com")) throw new Error(`unexpected fetch: ${href}`);
    return new Response(JSON.stringify(prices), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

describe("cryptoPriceHandler", () => {
  it("returns prices for known symbols", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 }, ethereum: { usd: 2300 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BTC", "ETH"], currency: "usd" }),
    );

    expect(result.source).toBe("coingecko");
    expect(result.currency).toBe("usd");
    expect(result.prices).toHaveLength(2);
    expect(result.prices.find((p) => p.symbol === "BTC")?.price).toBe(77000);
    expect(result.prices.find((p) => p.symbol === "ETH")?.price).toBe(2300);
  });

  it("accepts full coin names (case-insensitive)", async () => {
    mockCoinGecko({ ripple: { usd: 1.5 }, stellar: { usd: 0.1 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["XRP", "XLM"] }),
    );

    expect(result.prices.find((p) => p.symbol === "XRP")?.price).toBe(1.5);
    expect(result.prices.find((p) => p.symbol === "XLM")?.price).toBe(0.1);
  });

  it("accepts comma-separated string instead of array (model coercion)", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 }, ethereum: { usd: 2300 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: "BTC,ETH", currency: "usd" }),
    );

    expect(result.prices).toHaveLength(2);
    expect(result.prices.find((p) => p.symbol === "BTC")?.price).toBe(77000);
    expect(result.prices.find((p) => p.symbol === "ETH")?.price).toBe(2300);
  });

  it("accepts single coin as string instead of array (model coercion)", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: "BTC" }),
    );

    expect(result.prices).toHaveLength(1);
    expect(result.prices[0]?.price).toBe(77000);
  });

  it("defaults currency to usd when omitted", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"] }));

    expect(result.currency).toBe("usd");
  });

  it("defaults currency to usd when it is an empty string", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"], currency: "" }));

    expect(result.currency).toBe("usd");
    expect(result.prices[0]?.price).toBe(77000);
  });

  it("trims whitespace around the currency (' EUR ')", async () => {
    mockCoinGecko({ bitcoin: { eur: 70000 } });

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"], currency: " EUR " }));

    expect(result.currency).toBe("eur");
    expect(result.prices[0]?.price).toBe(70000);
  });

  it("includes coin name in each price row", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"] }));

    expect(result.prices[0]?.name).toBe("Bitcoin");
    expect(result.prices[0]?.symbol).toBe("BTC");
  });

  it("resolves BONK (reported coverage gap) and other added coins", async () => {
    mockCoinGecko({ bonk: { usd: 0.0000234 }, dogwifcoin: { usd: 1.8 }, binancecoin: { usd: 600 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BONK", "WIF", "BNB"] }),
    );

    const bonk = result.prices.find((p) => p.symbol === "BONK");
    expect(bonk?.price).toBe(0.0000234);
    expect(bonk?.notFound).toBeUndefined();
    expect(bonk?.name).toBe("Bonk");
    expect(result.prices.find((p) => p.symbol === "WIF")?.price).toBe(1.8);
    expect(result.prices.find((p) => p.symbol === "BNB")?.price).toBe(600);
  });

  it("resolves XNO (Nano) through the CoinGecko id nano", async () => {
    let requestedIds = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedIds = new URL(href).searchParams.get("ids") ?? "";
      return new Response(JSON.stringify({ nano: { usd: 0.92 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["xno"] }));

    expect(requestedIds.split(",")).toContain("nano");
    const xno = result.prices.find((p) => p.symbol === "XNO");
    expect(xno?.name).toBe("Nano");
    expect(xno?.price).toBe(0.92);
    expect(xno?.notFound).toBeUndefined();
  });

  it("lists XNO among the supported symbols in the tool description", () => {
    expect(cryptoPriceTool.description).toMatch(/\bXNO\b/);
  });

  it("resolves Nano's older tickers NANO and XRB to the same CoinGecko id", async () => {
    mockCoinGecko({ nano: { usd: 0.92 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["NANO", "xrb", "XNO"] }),
    );

    expect(result.prices).toHaveLength(3);
    for (const symbol of ["NANO", "XRB", "XNO"]) {
      const row = result.prices.find((p) => p.symbol === symbol);
      expect(row?.name).toBe("Nano");
      expect(row?.price).toBe(0.92);
      expect(row?.notFound).toBeUndefined();
    }
  });

  it("names NANO and XRB in the tool description", () => {
    expect(cryptoPriceTool.description).toMatch(/\bNANO\b/);
    expect(cryptoPriceTool.description).toMatch(/\bXRB\b/);
  });

  it("normalizes lowercase/whitespace symbols (bonk, ' BTC ')", async () => {
    mockCoinGecko({ bonk: { usd: 0.0000234 }, bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["bonk", " BTC "] }),
    );

    expect(result.prices.find((p) => p.symbol === "BONK")?.price).toBe(0.0000234);
    expect(result.prices.find((p) => p.symbol === "BTC")?.price).toBe(77000);
  });

  it("marks unknown coins as not_found rather than throwing", async () => {
    mockCoinGecko({ bitcoin: { usd: 77000 } });

    const result = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BTC", "FAKECOIN"] }),
    );

    const fake = result.prices.find((p) => p.symbol === "FAKECOIN");
    expect(fake?.price).toBeNull();
    expect(fake?.notFound).toBe(true);
  });

  it("makes only one CoinGecko request even when called 4 times separately", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(
        JSON.stringify({ bitcoin: { usd: 77000 }, ripple: { usd: 1.5 }, ethereum: { usd: 2300 }, stellar: { usd: 0.1 } }),
        { status: 200 },
      );
    }) as typeof fetch;

    await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"] }));
    await Effect.runPromise(cryptoPriceHandler({ coins: ["XRP"] }));
    await Effect.runPromise(cryptoPriceHandler({ coins: ["ETH"] }));
    await Effect.runPromise(cryptoPriceHandler({ coins: ["XLM"] }));

    expect(fetchCount).toBe(1);
  });

  it("makes only one CoinGecko request when called concurrently (parallel tool batch)", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      await new Promise<void>((r) => setTimeout(r, 5));
      return new Response(
        JSON.stringify({ bitcoin: { usd: 77000 }, ripple: { usd: 1.5 }, ethereum: { usd: 2300 }, nano: { usd: 1.1 } }),
        { status: 200 },
      );
    }) as typeof fetch;

    const results = await Promise.all(
      ["BTC", "XRP", "ETH", "XNO"].map((coin) =>
        Effect.runPromise(cryptoPriceHandler({ coins: [coin] })),
      ),
    );

    expect(fetchCount).toBe(1);
    expect(results.map((r) => r.prices[0]?.price)).toEqual([77000, 1.5, 2300, 1.1]);
  });

  it("does not keep a failed request: the next call fetches again", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      if (fetchCount === 1) return new Response("oops", { status: 500 });
      return new Response(JSON.stringify({ bitcoin: { usd: 77000 } }), { status: 200 });
    }) as typeof fetch;

    const err = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BTC"] }).pipe(Effect.flip),
    );
    expect(err).toBeInstanceOf(ToolExecutionError);

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"] }));
    expect(result.prices[0]?.price).toBe(77000);
    expect(fetchCount).toBe(2);
  });

  it("retries on 429 and succeeds on second attempt", async () => {
    setRetryBaseMs(0);
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      if (attempts < 2) return new Response("{}", { status: 429 });
      return new Response(JSON.stringify({ bitcoin: { usd: 77000 } }), { status: 200 });
    }) as typeof fetch;

    const result = await Effect.runPromise(cryptoPriceHandler({ coins: ["BTC"] }));
    expect(result.prices[0]?.price).toBe(77000);
    expect(attempts).toBe(2);
  });

  it("returns ToolExecutionError on network failure", async () => {
    globalThis.fetch = (async () => { throw new Error("network down"); }) as typeof fetch;

    const err = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BTC"] }).pipe(Effect.flip),
    );
    expect(err).toBeInstanceOf(ToolExecutionError);
  });

  it("returns ToolExecutionError on non-200 response", async () => {
    mockCoinGecko({}, 500);

    const err = await Effect.runPromise(
      cryptoPriceHandler({ coins: ["BTC"] }).pipe(Effect.flip),
    );
    expect(err).toBeInstanceOf(ToolExecutionError);
  });
});

// The docs page lists the symbols the tool takes; it had stopped at the first 29
// while the tool grew to 50+ coins (BNB, USDT, XMR, XNO, ...).
describe("crypto-price docs", () => {
  const symbols = (text: string) => new Set(text.match(/\b[A-Z]{2,6}\b/g) ?? []);
  const docs = readFileSync(
    join(import.meta.dir, "../../../../apps/docs/src/content/docs/guides/tools/built-in-tools.mdx"),
    "utf8",
  );
  const docsLine = docs.split("\n").find((l) => l.startsWith("**Supported symbols:**")) ?? "";
  const toolList = cryptoPriceTool.description.split("Supported symbols:")[1]?.split(". ")[0] ?? "";

  it("lists the same symbols as the tool description", () => {
    expect(docsLine).not.toBe("");
    expect([...symbols(docsLine.replace("**Supported symbols:**", ""))].sort()).toEqual([...symbols(toolList)].sort());
  });

  it("every listed symbol is priced, none comes back as not found", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    const coins = [...symbols(docsLine.replace("**Supported symbols:**", ""))];
    const result = await Effect.runPromise(cryptoPriceHandler({ coins, currency: "usd" }));
    const notFound = result.prices.filter((p) => p.notFound).map((p) => p.symbol);
    expect(notFound).toEqual([]);
    expect(result.prices.map((p) => p.symbol)).toContain("XNO");
  });
});
