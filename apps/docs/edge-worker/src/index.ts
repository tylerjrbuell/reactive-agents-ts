/**
 * Edge counter for agent fetches of the docs site (Cloudflare Worker).
 *
 * A coding agent that fetches `/llms.txt`, a `.md` page twin or a skill file
 * runs no page script, so the site's Umami script never sees it. This Worker
 * sits on those paths only. It returns the origin response untouched and, after
 * the response is on its way, sends one Umami event (`agent_fetch`) naming the
 * surface and the class of client.
 *
 * Rules this file keeps:
 * - The response is the origin's own `Response` object. Nothing is added,
 *   removed, cached differently, redirected or blocked.
 * - Tracking can never delay or fail a response: the event is scheduled with
 *   `ctx.waitUntil` after the origin answered, every error is swallowed, and
 *   the Umami call has a short timeout.
 * - The event carries a path (no query string), a surface and a client class.
 *   No visitor IP, cookie, referer, query string or raw user-agent is sent.
 *
 * Dependency-free on purpose: standard `Request`, `Response` and `fetch` only.
 * Deploy and rollback steps: ../README.md.
 */

/** Values from `[vars]` in wrangler.toml. A missing value turns tracking off. */
export interface Env {
  /** Umami collect endpoint, for example `https://analytics.example/api/send`. */
  readonly UMAMI_ENDPOINT?: string;
  /** Umami website id (UUID) the events are filed under. */
  readonly UMAMI_WEBSITE_ID?: string;
  /** Timeout for the Umami call in milliseconds. Default 2000. */
  readonly UMAMI_TIMEOUT_MS?: string;
}

/** The part of the Workers execution context this Worker uses. */
export interface EdgeContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export type Surface =
  | "llms-txt"
  | "llms-full"
  | "llms-small"
  | "md-twin"
  | "skills-index"
  | "skill-file";

export type ClientClass =
  | "claude"
  | "openai"
  | "perplexity"
  | "google"
  | "cursor"
  | "other-ai-crawler"
  | "other-bot"
  | "script"
  | "browser"
  | "unknown";

export interface AgentFetchEvent {
  readonly hostname: string;
  readonly surface: Surface;
  readonly path: string;
  readonly client: ClientClass;
}

export const EVENT_NAME = "agent_fetch";

/**
 * User-agent of the Worker's own request to Umami. Umami drops every event
 * whose request user-agent matches the `isbot` pattern list (it answers 200
 * `{"beep":"boop"}` and stores nothing), so this must not look like a bot and
 * must never be the visitor's user-agent. Checked against the live endpoint on
 * 2026-12-02. The client class travels in the event data instead.
 */
export const UMAMI_USER_AGENT = "Mozilla/5.0 ReactiveAgentsDocsEdge/1.0";

/**
 * Fixed address sent as Umami's `ip` override. It is a reserved documentation
 * address (RFC 5737), not a visitor's. Umami prefers this field over network
 * headers, so it derives no country and no session from the address the
 * request arrived with (Cloudflare can attach the visitor's address to a
 * subrequest inside one zone, which the Worker cannot switch off).
 */
export const UMAMI_FIXED_IP = "192.0.2.1";

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_PATH_LENGTH = 200;
const MAX_USER_AGENT_LENGTH = 512;

const SKILL_ROOTS = ["/.well-known/agent-skills/", "/.well-known/skills/"] as const;

/** Which agent surface a path is, or `null` for anything else (no event). */
export function surfaceForPath(pathname: string): Surface | null {
  if (pathname === "/llms.txt") return "llms-txt";
  if (pathname === "/llms-full.txt") return "llms-full";
  if (pathname === "/llms-small.txt") return "llms-small";
  for (const root of SKILL_ROOTS) {
    if (!pathname.startsWith(root)) continue;
    const rest = pathname.slice(root.length);
    if (rest === "") return null;
    return rest === "index.json" ? "skills-index" : "skill-file";
  }
  if (pathname.endsWith(".md")) return "md-twin";
  return null;
}

/**
 * Client classes, first match wins. To add a client, add a token to a row or
 * add a row; order matters only where one user-agent could match two rows
 * (vendor rows sit above the generic bot, script and browser rows).
 */
export const CLIENT_TABLE: ReadonlyArray<readonly [ClientClass, RegExp]> = [
  ["claude", /claude|anthropic/i],
  ["openai", /gptbot|chatgpt|oai-searchbot|openai|codex/i],
  ["perplexity", /perplexity/i],
  [
    "google",
    /googlebot|google-extended|googleother|google-cloudvertexbot|google-notebooklm|googleagent|gemini/i,
  ],
  ["cursor", /cursor/i],
  [
    "other-ai-crawler",
    /ccbot|bytespider|amazonbot|applebot|meta-external|facebookbot|cohere|diffbot|youbot|duckassistbot|mistralai|ai2bot|timpibot|omgili|imagesiftbot|exabot|firecrawl|tavily|jina|kagi|petalbot|windsurf|copilot/i,
  ],
  ["other-bot", /bot\b|crawl|spider|slurp|archiver|monitor|preview|headless/i],
  [
    "script",
    /\b(curl|wget|httpie|python|aiohttp|httpx|node|node-fetch|undici|axios|got|deno|bun|go-http-client|okhttp|java|ruby|reqwest|libwww-perl|guzzlehttp|php|postmanruntime|insomnia)\b/i,
  ],
  ["browser", /^Mozilla\/5\.0 .*\b(Chrome|Safari|Firefox|Edg|OPR)\//],
];

/** Class of client for a user-agent. The raw string never leaves this function. */
export function classifyClient(userAgent: string | null): ClientClass {
  const value = (userAgent ?? "").slice(0, MAX_USER_AGENT_LENGTH).trim();
  if (value === "") return "unknown";
  for (const [client, pattern] of CLIENT_TABLE) {
    if (pattern.test(value)) return client;
  }
  return "unknown";
}

/**
 * The event for one request and origin status, or `null` when none is sent:
 * only GET, only a 2xx or 304 answer, only an agent surface.
 */
export function describeFetch(request: Request, status: number): AgentFetchEvent | null {
  if (request.method !== "GET") return null;
  if (!((status >= 200 && status < 300) || status === 304)) return null;
  const url = new URL(request.url);
  const surface = surfaceForPath(url.pathname);
  if (surface === null) return null;
  return {
    hostname: url.hostname,
    surface,
    path: url.pathname.slice(0, MAX_PATH_LENGTH),
    client: classifyClient(request.headers.get("user-agent")),
  };
}

/** The JSON body sent to Umami for one event. Everything sent is listed here. */
export function umamiBody(websiteId: string, event: AgentFetchEvent): string {
  return JSON.stringify({
    type: "event",
    payload: {
      website: websiteId,
      hostname: event.hostname,
      url: event.path,
      name: EVENT_NAME,
      ip: UMAMI_FIXED_IP,
      data: { surface: event.surface, path: event.path, client: event.client },
    },
  });
}

function timeoutMs(env: Env): number {
  const parsed = Number(env.UMAMI_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * Send one event to Umami. Never rejects: a missing setting, a network error,
 * a timeout or a non-2xx answer all end the same way, silently.
 */
export async function sendEvent(env: Env, event: AgentFetchEvent): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const endpoint = env.UMAMI_ENDPOINT;
    const websiteId = env.UMAMI_WEBSITE_ID;
    if (!endpoint || !websiteId) return;
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs(env));
    const result = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UMAMI_USER_AGENT },
      body: umamiBody(websiteId, event),
      signal: controller.signal,
    });
    await result.body?.cancel();
  } catch {
    // Tracking is best effort. Nothing to do and nobody to tell.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const worker = {
  async fetch(request: Request, env: Env, ctx: EdgeContext): Promise<Response> {
    try {
      // If this Worker ever throws, Cloudflare serves the origin instead of an error page.
      ctx.passThroughOnException?.();
    } catch {
      // Not available in this runtime: the code below still passes through.
    }
    const response = await fetch(request);
    try {
      const event = describeFetch(request, response.status);
      if (event !== null) ctx.waitUntil(sendEvent(env, event));
    } catch {
      // A tracking fault must never change the response.
    }
    return response;
  },
};

export default worker;
