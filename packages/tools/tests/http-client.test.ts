import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import type { PinnedRequest, PinnedTransport } from "@reactive-agents/runtime-shim";
import { httpGetHandler } from "../src/skills/http-client.js";

const PUBLIC_IP = "93.184.216.34";

/** Hermetic network: every host resolves to a public IP, requests go to `respond`. */
const net = (respond: (req: PinnedRequest) => Response | Promise<Response>) => ({
  resolve: async () => [PUBLIC_IP],
  transport: (async (req) => respond(req)) as PinnedTransport,
});

const get = async (
  respond: (req: PinnedRequest) => Response | Promise<Response>,
  url = "https://example.com/",
): Promise<{ body: unknown }> =>
  (await Effect.runPromise(httpGetHandler({ network: net(respond) })({ url }))) as { body: unknown };

describe("httpGetHandler body handling", () => {
  it("returns plain text body untouched under the size cap", async () => {
    const result = await get(() => new Response("hello world", { status: 200, headers: { "content-type": "text/plain" } }));
    expect(result.body).toBe("hello world");
  });

  it("parses a JSON content-type response into an object", async () => {
    const result = await get(
      () =>
        new Response(JSON.stringify({ ok: true, n: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    expect(result.body).toEqual({ ok: true, n: 1 });
  });

  // 2026-09-03: nothing bounded response.text()/response.json() before this
  // fix — a pathological multi-MB body would be read and parsed in full
  // before compressToolResult (which only runs downstream, in the kernel)
  // ever got a chance to act.
  it("caps an oversized body before it is ever JSON-parsed, with a clear truncation message", async () => {
    const big = "Z".repeat(2_500_000);
    const result = await get(() => new Response(big, { status: 200, headers: { "content-type": "text/plain" } }));
    expect(typeof result.body).toBe("string");
    const body = result.body as string;
    expect(body.length).toBeLessThan(2_000_300); // 2M cap + truncation-message prefix, well short of the 2.5M raw body
    expect(body).toContain("Response body truncated");
    // The body is cut while streaming, so the raw length is no longer known; the cap is named.
    expect(body).toContain("2000000-char");
  });

  it("falls back to raw text when content-type claims JSON but the body doesn't parse", async () => {
    const result = await get(
      () => new Response("not actually json", { status: 200, headers: { "content-type": "application/json" } }),
    );
    expect(result.body).toBe("not actually json");
  });

  it("strips multiline <style> and <script> blocks with attributes from text/html SSR pages", async () => {
    const ssrHtml = [
      "<!DOCTYPE html><html><head>",
      '<style data-emotion="css 1a2b3c" media="screen">',
      ":root { --palette-bg: #ffffff; --dls-liteimage-background-color: transparent;\n",
      "  --linaria-theme-color-primary: #FF385C; }",
      ".card_x1y2 { display: flex; background: var(--palette-bg); }",
      "</style>",
      '<script id="__NEXT_DATA__" type="application/json">',
      '{"props":{"pageProps":{"secretCssVar":"--palette-bg","hydration":true}}}',
      "</script>",
      "</head><body>",
      '<style type="text/css">\n.inline-banner { color: red; }\n</style>',
      "<h1>Cozy Cabin in Asheville</h1>",
      "<p>$185 per night &amp; free cancellation</p>",
      '<script async src="/chunk.js">window.__BOOT = { x: 1 };</script>',
      "<noscript>Please enable JavaScript</noscript>",
      "<svg><path d='M0 0 L10 10'/><text>SVG_NOISE</text></svg>",
      "</body></html>",
    ].join("\n");

    const result = await get(
      () =>
        new Response(ssrHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    expect(typeof result.body).toBe("string");
    const body = result.body as string;
    expect(body).toContain("Cozy Cabin in Asheville");
    expect(body).toContain("$185 per night & free cancellation");
    expect(body).not.toContain("--palette-bg");
    expect(body).not.toContain("--dls-liteimage-background-color");
    expect(body).not.toContain("--linaria-theme-color-primary");
    expect(body).not.toContain(".card_x1y2");
    expect(body).not.toContain(".inline-banner");
    expect(body).not.toContain("__NEXT_DATA__");
    expect(body).not.toContain("window.__BOOT");
    expect(body).not.toContain("Please enable JavaScript");
    expect(body).not.toContain("SVG_NOISE");
    expect(body).not.toContain("<h1>");
  });

  it("strips unclosed trailing <style> or <script> blocks in truncated text/html responses", async () => {
    const truncatedStyleHtml =
      "<html><body><h1>Listing</h1><p>Oceanfront Villa - $240/night</p>" +
      '<style data-ssr="1">:root { --huge-var: 1; --another-var: 2;';
    const result = await get(
      () =>
        new Response(truncatedStyleHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const body = result.body as string;
    expect(body).toContain("Listing");
    expect(body).toContain("Oceanfront Villa - $240/night");
    expect(body).not.toContain("--huge-var");
    expect(body).not.toContain("--another-var");
  });

  it("strips <style> and <script> blocks from application/xhtml+xml responses", async () => {
    const xhtml =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><style>.a{--x:1}</style></head>' +
      "<body><p>XHTML Content</p><script>alert(1)</script></body></html>";
    const result = await get(
      () =>
        new Response(xhtml, {
          status: 200,
          headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
        }),
    );
    const body = result.body as string;
    expect(body).toContain("XHTML Content");
    expect(body).not.toContain("--x:1");
    expect(body).not.toContain("alert(1)");
  });

  it("leaves <style> literals untouched in text/plain responses", async () => {
    const plain = "Example CSS tag: <style>.a { --x: 1; }</style>";
    const result = await get(
      () => new Response(plain, { status: 200, headers: { "content-type": "text/plain" } }),
    );
    expect(result.body).toBe(plain);
  });
});

describe("httpGetHandler DNS pinning (rebinding)", () => {
  it("connects to the validated address and never re-resolves", async () => {
    let lookups = 0;
    const connected: string[] = [];
    // First answer public, any later answer private: a plain fetch() would
    // re-resolve and could land on the rebound address.
    const resolve = async (): Promise<string[]> => (++lookups === 1 ? [PUBLIC_IP] : ["169.254.169.254"]);
    const transport: PinnedTransport = async (req) => {
      connected.push(req.address);
      return new Response("ok", { status: 200 });
    };
    await Effect.runPromise(
      httpGetHandler({ network: { resolve, transport } })({ url: "https://rebind.example/" }),
    );
    expect(connected).toEqual([PUBLIC_IP]);
    expect(lookups).toBe(1);
  });

  it("re-pins each redirect hop and refuses a hop that resolves private", async () => {
    const connected: string[] = [];
    const resolve = async (host: string): Promise<string[]> =>
      host === "internal.example" ? ["10.0.0.5"] : [PUBLIC_IP];
    const transport: PinnedTransport = async (req) => {
      connected.push(req.address);
      return new Response(null, { status: 302, headers: { location: "https://internal.example/secret" } });
    };
    await expect(
      Effect.runPromise(httpGetHandler({ network: { resolve, transport } })({ url: "https://start.example/" })),
    ).rejects.toThrow(/private address/);
    expect(connected).toEqual([PUBLIC_IP]);
  });

  it("refuses a host that resolves private without opening a connection", async () => {
    let connected = false;
    const transport: PinnedTransport = async () => {
      connected = true;
      return new Response("x");
    };
    await expect(
      Effect.runPromise(
        httpGetHandler({ network: { resolve: async () => ["127.0.0.1"], transport } })({ url: "https://evil.example/" }),
      ),
    ).rejects.toThrow(/private address/);
    expect(connected).toBe(false);
  });
});

describe("httpGetHandler failure statuses and soft 404s", () => {
  const run = (respond: () => Response, url = "https://example.com/missing") =>
    Effect.runPromise(httpGetHandler({ network: net(respond) })({ url }).pipe(Effect.either));

  it("fails on HTTP 404 naming status and URL", async () => {
    const r = await run(() => new Response("nope", { status: 404 }));
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") {
      expect(r.left.message).toContain("404");
      expect(r.left.message).toContain("https://example.com/missing");
      expect(r.left.message).toContain("different");
    }
  });

  it("fails on HTTP 500", async () => {
    const r = await run(() => new Response("boom", { status: 500 }));
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") expect(r.left.message).toContain("500");
  });

  it("fails on a 200 tiny 'Page not found' body", async () => {
    const r = await run(
      () =>
        new Response("<html><body><h1>Page not found</h1></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") expect(r.left.message).toContain("not found");
  });

  it("succeeds on a normal 200 HTML page", async () => {
    const r = await run(
      () => new Response("<html><body><p>Welcome to the docs. Lots of content.</p></body></html>", { status: 200 }),
    );
    expect(r._tag).toBe("Right");
  });

  it("succeeds on a large page that merely mentions 'page not found'", async () => {
    const big = "Article text. ".repeat(400) + " handling page not found errors";
    const r = await run(() => new Response(big, { status: 200 }));
    expect(r._tag).toBe("Right");
  });

  it("succeeds on a JSON 200 body", async () => {
    const r = await run(
      () =>
        new Response(JSON.stringify({ msg: "not found 404" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    expect(r._tag).toBe("Right");
  });

  it("succeeds when a redirect resolves to a normal 200", async () => {
    let n = 0;
    const r = await run(() =>
      ++n === 1
        ? new Response(null, { status: 302, headers: { location: "https://example.com/real" } })
        : new Response("real content here", { status: 200 }),
    );
    expect(r._tag).toBe("Right");
  });

  it("fails when redirects never end instead of returning the last 3xx as a success", async () => {
    let n = 0;
    const r = await run(() => {
      n++;
      return new Response(null, { status: 302, headers: { location: "https://example.com/loop" } });
    });
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") {
      expect(r.left.message).toContain("redirect");
      expect(r.left.message).toContain("https://example.com/loop");
    }
    // The first request plus five followed hops; no further request is made.
    expect(n).toBe(6);
  });
});
