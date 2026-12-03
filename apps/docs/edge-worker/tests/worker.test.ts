import { afterEach, describe, expect, it } from "bun:test";
import worker, {
  CLIENT_TABLE,
  EVENT_NAME,
  UMAMI_FIXED_IP,
  UMAMI_USER_AGENT,
  classifyClient,
  describeFetch,
  sendEvent,
  surfaceForPath,
  type ClientClass,
  type EdgeContext,
  type Env,
  type Surface,
} from "../src/index.ts";

const ORIGIN = "https://docs.reactiveagents.dev";
const UMAMI = "https://analytics.test/api/send";
const WEBSITE_ID = "00000000-0000-4000-8000-000000000000";
const ENV: Env = { UMAMI_ENDPOINT: UMAMI, UMAMI_WEBSITE_ID: WEBSITE_ID, UMAMI_TIMEOUT_MS: "30" };

const VISITOR_IP = "203.0.113.77";
const CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CLAUDEBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";

interface UmamiCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

type UmamiBehavior = "ok" | "500" | "throw" | "hang";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Replace global fetch: calls to the Umami endpoint are recorded and answered
 * per `umami`; every other call is the origin and answers with `origin`.
 */
function mockFetch(origin: Response | Error, umami: UmamiBehavior = "ok") {
  const umamiCalls: UmamiCall[] = [];
  const originRequests: unknown[] = [];
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    if (input === UMAMI) {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      umamiCalls.push({
        url: UMAMI,
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (umami === "throw") throw new Error("umami is down");
      if (umami === "500") return new Response("boom", { status: 500 });
      if (umami === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return new Response('{"ok":true}', { status: 200 });
    }
    originRequests.push(input);
    if (origin instanceof Error) throw origin;
    return origin;
  };
  globalThis.fetch = fake as typeof fetch;
  return { umamiCalls, originRequests };
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  let passThrough = 0;
  const ctx: EdgeContext = {
    waitUntil(promise) {
      pending.push(promise);
    },
    passThroughOnException() {
      passThrough += 1;
    },
  };
  return {
    ctx,
    pending,
    passThroughCalls: () => passThrough,
    /** Resolves when every scheduled task settled; rejects if one rejected. */
    settle: () => Promise.all(pending),
  };
}

function get(path: string, userAgent: string | null = CLAUDEBOT, extra: Record<string, string> = {}) {
  const headers = new Headers(extra);
  if (userAgent !== null) headers.set("user-agent", userAgent);
  return new Request(`${ORIGIN}${path}`, { method: "GET", headers });
}

function eventData(call: UmamiCall): { surface: Surface; path: string; client: ClientClass } {
  return JSON.parse(call.body).payload.data;
}

describe("pass-through: the response returned is the origin's own object", () => {
  const cases: ReadonlyArray<readonly [string, number, string | null, number]> = [
    ["200", 200, "# llms", 1],
    ["304", 304, null, 1],
    ["404", 404, "not found", 0],
    ["500", 500, "origin error", 0],
  ];
  for (const [label, status, body, events] of cases) {
    it(`${label}: same object, same status, headers and body bytes; ${events} event(s)`, async () => {
      const origin = new Response(body, {
        status,
        headers: { "cache-control": "max-age=600", etag: '"abc"', "x-github-request-id": "1234" },
      });
      const headersBefore = [...origin.headers.entries()];
      const { umamiCalls, originRequests } = mockFetch(origin);
      const { ctx, settle } = makeCtx();
      const request = get("/llms.txt");

      const result = await worker.fetch(request, ENV, ctx);
      await settle();

      expect(result).toBe(origin);
      expect(originRequests).toEqual([request]);
      expect(result.status).toBe(status);
      expect([...result.headers.entries()]).toEqual(headersBefore);
      expect(result.bodyUsed).toBe(false);
      if (body !== null) expect(await result.text()).toBe(body);
      expect(umamiCalls.length).toBe(events);
    });
  }

  it("an origin error is rethrown as is and no event is sent", async () => {
    const failure = new Error("origin unreachable");
    const { umamiCalls } = mockFetch(failure);
    const { ctx, pending, passThroughCalls } = makeCtx();

    let caught: unknown;
    try {
      await worker.fetch(get("/llms.txt"), ENV, ctx);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(pending.length).toBe(0);
    expect(umamiCalls.length).toBe(0);
    // Cloudflare then serves the origin directly instead of an error page.
    expect(passThroughCalls()).toBe(1);
  });

  it("works without passThroughOnException, and when it throws", async () => {
    const origin = new Response("ok");
    mockFetch(origin);
    const bare: EdgeContext = { waitUntil() {} };
    expect(await worker.fetch(get("/llms.txt"), ENV, bare)).toBe(origin);
    const throwing: EdgeContext = {
      waitUntil() {},
      passThroughOnException() {
        throw new Error("no");
      },
    };
    expect(await worker.fetch(get("/llms.txt"), ENV, throwing)).toBe(origin);
  });

  it("a waitUntil that throws leaves the response untouched", async () => {
    const origin = new Response("ok");
    mockFetch(origin);
    const ctx: EdgeContext = {
      waitUntil() {
        throw new Error("context closed");
      },
    };
    expect(await worker.fetch(get("/llms.txt"), ENV, ctx)).toBe(origin);
  });
});

describe("when an event is sent", () => {
  for (const method of ["HEAD", "POST", "OPTIONS", "PUT", "DELETE"]) {
    it(`no event for ${method}`, async () => {
      const origin = new Response(null, { status: 200 });
      const { umamiCalls } = mockFetch(origin);
      const { ctx, pending, settle } = makeCtx();
      const request = new Request(`${ORIGIN}/llms.txt`, { method, headers: { "user-agent": CLAUDEBOT } });

      expect(await worker.fetch(request, ENV, ctx)).toBe(origin);
      await settle();

      expect(pending.length).toBe(0);
      expect(umamiCalls.length).toBe(0);
    });
  }

  for (const status of [301, 400, 403, 404, 429, 500, 503]) {
    it(`no event for origin status ${status}`, () => {
      expect(describeFetch(get("/llms.txt"), status)).toBeNull();
    });
  }

  for (const status of [200, 206, 304]) {
    it(`an event for origin status ${status}`, () => {
      expect(describeFetch(get("/llms.txt"), status)).not.toBeNull();
    });
  }

  it("no event for a path that is not an agent surface (a wide route passes pages through)", async () => {
    for (const path of ["/", "/guides/quickstart/", "/_astro/app.js", "/robots.txt", "/rss.xml"]) {
      const origin = new Response("<html>");
      const { umamiCalls } = mockFetch(origin);
      const { ctx, pending } = makeCtx();
      expect(await worker.fetch(get(path, CHROME), ENV, ctx)).toBe(origin);
      expect(pending.length).toBe(0);
      expect(umamiCalls.length).toBe(0);
    }
  });

  it("exactly one event per counted request", async () => {
    const { umamiCalls } = mockFetch(new Response("ok"));
    const { ctx, pending, settle } = makeCtx();
    await worker.fetch(get("/guides/quickstart.md"), ENV, ctx);
    await settle();
    expect(pending.length).toBe(1);
    expect(umamiCalls.length).toBe(1);
    expect(JSON.parse(umamiCalls[0].body).payload.name).toBe(EVENT_NAME);
    expect(eventData(umamiCalls[0])).toEqual({
      surface: "md-twin",
      path: "/guides/quickstart.md",
      client: "claude",
    });
  });

  it("no event and no fetch to Umami when a setting is missing", async () => {
    for (const env of [{}, { UMAMI_ENDPOINT: UMAMI }, { UMAMI_WEBSITE_ID: WEBSITE_ID }] as Env[]) {
      const origin = new Response("ok");
      const { umamiCalls } = mockFetch(origin);
      const { ctx, settle } = makeCtx();
      expect(await worker.fetch(get("/llms.txt"), env, ctx)).toBe(origin);
      await settle();
      expect(umamiCalls.length).toBe(0);
    }
  });
});

describe("surface for a path", () => {
  const table: ReadonlyArray<readonly [string, Surface | null]> = [
    ["/llms.txt", "llms-txt"],
    ["/llms-full.txt", "llms-full"],
    ["/llms-small.txt", "llms-small"],
    ["/index.md", "md-twin"],
    ["/telemetry.md", "md-twin"],
    ["/guides/quickstart.md", "md-twin"],
    ["/reference/builder-api/limits-cost-resilience.md", "md-twin"],
    ["/.well-known/agent-skills/index.json", "skills-index"],
    ["/.well-known/skills/index.json", "skills-index"],
    ["/.well-known/agent-skills/reactive-agents/SKILL.md", "skill-file"],
    ["/.well-known/skills/tool-creation/SKILL.md", "skill-file"],
    ["/.well-known/agent-skills/", null],
    ["/", null],
    ["/guides/quickstart/", null],
    ["/llms.txt.bak", null],
    ["/robots.txt", null],
    ["/sitemap-index.xml", null],
  ];
  for (const [path, surface] of table) {
    it(`${path} -> ${surface ?? "none"}`, () => {
      expect(surfaceForPath(path)).toBe(surface);
    });
  }
});

describe("client class for a user-agent", () => {
  const table: ReadonlyArray<readonly [string | null, ClientClass]> = [
    [CLAUDEBOT, "claude"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)", "claude"],
    ["Claude-User (claude-code/2.0.31; +https://support.anthropic.com/)", "claude"],
    ["claude-cli/2.0.31 (external, cli)", "claude"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", "openai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", "openai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot", "openai"],
    ["codex_cli_rs/0.46.0 (Ubuntu 24.04; x86_64) xterm-256color", "openai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)", "perplexity"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)", "perplexity"],
    ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "google"],
    ["Mozilla/5.0 (compatible; Google-CloudVertexBot/1.0; +https://cloud.google.com/vertex-ai)", "google"],
    ["GoogleOther", "google"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cursor/0.48.7 Chrome/132.0.6834.210 Electron/34.3.4 Safari/537.36", "cursor"],
    ["CCBot/2.0 (https://commoncrawl.org/faq/)", "other-ai-crawler"],
    ["Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)", "other-ai-crawler"],
    ["meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)", "other-ai-crawler"],
    ["Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36", "other-ai-crawler"],
    ["Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)", "other-bot"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36", "other-bot"],
    ["curl/8.5.0", "script"],
    ["Wget/1.21.4", "script"],
    ["node", "script"],
    ["undici", "script"],
    ["axios/1.7.9", "script"],
    ["python-requests/2.32.3", "script"],
    ["Python-urllib/3.12", "script"],
    ["python-httpx/0.27.2", "script"],
    ["Go-http-client/2.0", "script"],
    ["Bun/1.3.10", "script"],
    ["Deno/2.1.4", "script"],
    [CHROME, "browser"],
    ["Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "browser"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "browser"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "browser"],
    ["SomethingNobodyKnows 3", "unknown"],
    ["", "unknown"],
    [null, "unknown"],
  ];

  for (const [userAgent, client] of table) {
    it(`${userAgent === null ? "(no header)" : userAgent.slice(0, 70) || "(empty)"} -> ${client}`, async () => {
      expect(classifyClient(userAgent)).toBe(client);

      // End to end: one event, carrying the class and nothing of the raw string.
      const { umamiCalls } = mockFetch(new Response("ok"));
      const { ctx, settle } = makeCtx();
      await worker.fetch(get("/.well-known/agent-skills/index.json", userAgent), ENV, ctx);
      await settle();
      expect(umamiCalls.length).toBe(1);
      expect(eventData(umamiCalls[0])).toEqual({
        surface: "skills-index",
        path: "/.well-known/agent-skills/index.json",
        client,
      });
    });
  }

  it("every class in the table is one the event can carry, and no pattern is global or sticky", () => {
    for (const [client, pattern] of CLIENT_TABLE) {
      expect(typeof client).toBe("string");
      // A `g` or `y` flag would make `test` stateful between requests.
      expect(pattern.flags.includes("g") || pattern.flags.includes("y")).toBe(false);
    }
  });
});

describe("tracking fails open", () => {
  for (const behavior of ["500", "throw", "hang"] as const) {
    it(`Umami ${behavior}: response untouched and the scheduled task resolves`, async () => {
      const origin = new Response("# llms", { status: 200, headers: { etag: '"abc"' } });
      const { umamiCalls } = mockFetch(origin, behavior);
      const { ctx, settle } = makeCtx();

      const result = await worker.fetch(get("/llms.txt"), ENV, ctx);
      // Resolves (never rejects), so the runtime logs no unhandled rejection.
      await settle();

      expect(result).toBe(origin);
      expect(result.status).toBe(200);
      expect(await result.text()).toBe("# llms");
      expect(umamiCalls.length).toBe(1);
    });
  }

  it("the response is returned before a slow Umami call ends", async () => {
    const origin = new Response("ok");
    mockFetch(origin, "hang");
    const { ctx, pending, settle } = makeCtx();

    const result = await worker.fetch(get("/llms.txt"), ENV, ctx);

    let settled = false;
    void pending[0].then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(result).toBe(origin);
    expect(settled).toBe(false);
    await settle();
  });

  it("the timeout aborts a hanging call", async () => {
    mockFetch(new Response("ok"), "hang");
    const started = Date.now();
    await sendEvent({ ...ENV, UMAMI_TIMEOUT_MS: "25" }, {
      hostname: "docs.reactiveagents.dev",
      surface: "llms-txt",
      path: "/llms.txt",
      client: "script",
    });
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("what leaves the Worker", () => {
  it("no visitor IP, raw user-agent, cookie, referer or query string, in body or headers", async () => {
    const { umamiCalls } = mockFetch(new Response("ok"));
    const { ctx, settle } = makeCtx();
    const rawUserAgent = "curl/8.5.0 secret-build-tag-9f3";
    const request = get("/guides/quickstart.md?token=hunter2&utm_source=x#frag", rawUserAgent, {
      cookie: "session=abc123cookie",
      referer: "https://internal.example/private-page",
      "cf-connecting-ip": VISITOR_IP,
      "x-forwarded-for": VISITOR_IP,
      "x-real-ip": VISITOR_IP,
      authorization: "Bearer topsecret",
      "accept-language": "de-CH",
    });

    await worker.fetch(request, ENV, ctx);
    await settle();

    expect(umamiCalls.length).toBe(1);
    const call = umamiCalls[0];
    expect(call.method).toBe("POST");

    // Headers: exactly these two, with the Worker's own fixed user-agent.
    expect(call.headers).toEqual({
      "content-type": "application/json",
      "user-agent": UMAMI_USER_AGENT,
    });

    // Body: exactly these keys and values.
    expect(JSON.parse(call.body)).toEqual({
      type: "event",
      payload: {
        website: WEBSITE_ID,
        hostname: "docs.reactiveagents.dev",
        url: "/guides/quickstart.md",
        name: "agent_fetch",
        ip: UMAMI_FIXED_IP,
        data: { surface: "md-twin", path: "/guides/quickstart.md", client: "script" },
      },
    });

    const everything = `${call.body} ${JSON.stringify(call.headers)}`;
    for (const forbidden of [
      VISITOR_IP,
      rawUserAgent,
      "curl/8.5.0",
      "secret-build-tag",
      "abc123cookie",
      "internal.example",
      "hunter2",
      "utm_source",
      "token=",
      "topsecret",
      "de-CH",
      "?",
    ]) {
      expect(everything.includes(forbidden)).toBe(false);
    }
  });

  it("the fixed address is a reserved documentation address, never a visitor's", () => {
    expect(UMAMI_FIXED_IP).toBe("192.0.2.1");
  });

  it("a very long path is cut", () => {
    const event = describeFetch(get(`/guides/${"a".repeat(500)}.md`), 200);
    expect(event?.path.length).toBe(200);
  });
});
