# Docs edge worker: count agent fetches

A Cloudflare Worker for `docs.reactiveagents.dev`. It is **not deployed by CI**;
the repo owner deploys it by hand with the steps below.

## What it does

A coding agent that fetches `/llms.txt`, a `.md` page twin or a skill file runs
no page script, so the Umami script on the site never sees it, and GitHub Pages
keeps no server logs. This Worker sits on those paths at the Cloudflare edge:

1. It forwards the request to the origin unchanged and returns the origin's
   response unchanged (same status, headers, body and caching).
2. After the response is on its way, and only for a `GET` that the origin
   answered with 2xx or 304, it sends one Umami event named `agent_fetch`.

A tracking fault cannot change, slow or break a response: the event is scheduled
with `ctx.waitUntil` after the origin answered, every error is swallowed, the
Umami call times out after 2 seconds, and `ctx.passThroughOnException()` makes
Cloudflare serve the origin directly if the Worker itself ever throws. The
Worker adds no header, rewrites nothing, redirects nothing and blocks nobody.

## What is sent

One `POST` to `UMAMI_ENDPOINT` per counted request. The complete body:

| Field | Value |
| --- | --- |
| `website` | `UMAMI_WEBSITE_ID` from `wrangler.toml` |
| `hostname` | host of the request (`docs.reactiveagents.dev`) |
| `url` | path of the file, no query string |
| `name` | `agent_fetch` |
| `ip` | always `192.0.2.1`, a reserved documentation address (see below) |
| `data.surface` | `llms-txt`, `llms-full`, `llms-small`, `md-twin`, `skills-index` or `skill-file` |
| `data.path` | path of the file, no query string, cut at 200 characters |
| `data.client` | class of client: `claude`, `openai`, `perplexity`, `google`, `cursor`, `other-ai-crawler`, `other-bot`, `script`, `browser` or `unknown` |

Request headers: `content-type: application/json` and the Worker's own fixed
`user-agent` (`Mozilla/5.0 ReactiveAgentsDocsEdge/1.0`). Nothing else.

## What is not collected

- No visitor IP address. The Worker reads none and sends none.
- No raw user-agent. The Worker reads it once, maps it to a class with the table
  in `src/index.ts` (`CLIENT_TABLE`), and sends the class only.
- No cookie, referer, query string, `Accept-Language` or any other request header.
- No response content.

Two limits of that statement, so nobody over-claims it:

- Cloudflare, not the Worker, sets the network headers on the Worker's request to
  Umami. Both hosts answer through Cloudflare under the `reactiveagents.dev`
  name, so they are most likely one zone, and for a subrequest inside one zone
  Cloudflare can put the visitor's address in `CF-Connecting-IP`. The
  Worker cannot switch that off. This is why the body carries the fixed `ip`
  value: Umami uses that field instead of the network headers (`getClientInfo`
  in Umami's `src/lib/detect.ts`), so it derives no country and no session from
  a visitor address. The live endpoint accepted the field on 2026-12-02; that
  Umami applied it was read from its source, not observed.
- Because every event has one user-agent and one address, Umami files all of
  them under one session. Count `agent_fetch` **events**; the visitor and visit
  figures for these events mean nothing, and they add about one visitor a month
  to the site totals.

## Why Umami needs the fixed user-agent

Umami runs the `isbot` pattern list on the user-agent of each request to
`/api/send`. For a match it answers `200 {"beep":"boop"}` and stores nothing.
Forwarding an agent's user-agent would therefore lose exactly the events this
Worker exists for, with no error to notice. Measured against the live endpoint
on 2026-12-02 with the event name `agent_fetch_selftest`:

| Request user-agent | Answer |
| --- | --- |
| `Mozilla/5.0 ReactiveAgentsDocsEdge/1.0` | `200`, body with `cache`, `sessionId`, `visitId` (stored) |
| `Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)` | `200 {"beep":"boop"}` (dropped) |

Both answers are `200`, so the status cannot tell a stored event from a dropped
one. If Umami is upgraded and `agent_fetch` goes quiet, repeat this check first.

## Routes, and the free-plan limit

The Workers free plan allows 100,000 Worker requests a day per account. Every
request a route matches uses one, whether or not an event is sent. The routes in
`wrangler.toml` are narrow for that reason and so that no page, script, style or
image request ever passes through this Worker.

Active routes: `/llms.txt`, `/llms-full.txt`, `/llms-small.txt`,
`/.well-known/agent-skills/*`, `/.well-known/skills/*`, `/index.md`,
`/telemetry.md`.

After the first deploy, open each route in the Cloudflare dashboard (the zone,
then Workers Routes) and set its fail mode to **Fail open** (Cloudflare docs:
Workers, Platform, Limits, "Daily requests").
With fail open, a request over the daily limit skips the Worker and is served
as if no Worker existed. With fail closed it gets a Cloudflare `1027` error
page, which must never happen on the docs.

### Markdown twins: an owner decision

Cloudflare route patterns allow `*` only at the end of the path, so
`docs.reactiveagents.dev/*.md` is not a valid route. Two twins sit at the site
root and have exact routes. All the others (168 of 170 on 2026-12-02) sit under
`/guides/`, `/features/`, `/reference/`, `/cookbook/` and `/concepts/`, and the
only way to reach them is to route those sections whole. Those five routes are
in `wrangler.toml`, commented out.

With them on:

- `md-twin` events are counted for every page twin. Without them, only
  `/index.md` and `/telemetry.md` are.
- Every HTML page view under those sections also passes through the Worker. The
  Worker sends no event for it and returns the origin response unchanged, but
  it uses one Worker request, and a Cloudflare Workers incident could then touch
  page views, not only agent files. Assets (`/_astro/`, `/pagefind/`, images)
  stay outside the routes.

Turn them on only with fail open set on every route, and after checking the
site's daily page views against the 100,000 limit.

## Deploy

Needs a Cloudflare account with access to the `reactiveagents.dev` zone. If the
zone has another name, change `zone_name` in `wrangler.toml` first.

```bash
cd apps/docs/edge-worker

# 1. Tests
bun test . --timeout 15000

# 2. Build without deploying, to see what would be uploaded
npx wrangler deploy --dry-run --outdir /tmp/docs-edge-worker-build

# 3. Record the headers before the Worker is in front (for step 2 of Verify)
curl -sS -D - -o /dev/null https://docs.reactiveagents.dev/llms.txt > /tmp/llms-before.txt

# 4. Log in once, then deploy
npx wrangler login
npx wrangler deploy
```

Then set **Fail open** on each route (see above).

## Verify

```bash
# 1. Each surface answers as before, and an event is sent for each
curl -sS -o /dev/null -w '%{http_code}\n' -A 'ClaudeBot/1.0' https://docs.reactiveagents.dev/llms.txt
curl -sS -o /dev/null -w '%{http_code}\n' -A 'GPTBot/1.2' https://docs.reactiveagents.dev/llms-full.txt
curl -sS -o /dev/null -w '%{http_code}\n' -A 'PerplexityBot/1.0' https://docs.reactiveagents.dev/.well-known/agent-skills/index.json
curl -sS -o /dev/null -w '%{http_code}\n' https://docs.reactiveagents.dev/.well-known/skills/reactive-agents/SKILL.md
curl -sS -o /dev/null -w '%{http_code}\n' -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' https://docs.reactiveagents.dev/index.md

# 2. The response did not change (only date, age, cf-ray and similar per-request headers may differ)
curl -sS -D - -o /dev/null https://docs.reactiveagents.dev/llms.txt > /tmp/llms-after.txt
diff /tmp/llms-before.txt /tmp/llms-after.txt

# 3. A missing file still gives the origin's 404 and sends no event
curl -sS -o /dev/null -w '%{http_code}\n' https://docs.reactiveagents.dev/.well-known/agent-skills/nope.json

# 4. Watch the Worker while you run the commands above
npx wrangler tail
```

In Umami (`analytics.reactiveagents.dev`), open the website's Realtime view, or
Events and then `agent_fetch`. The five requests in step 1 should show five
events with `client` = `claude`, `openai`, `perplexity`, `script`, `browser` and
the matching `surface`. Step 3 should add none.

## Roll back

Deleting the routes takes the Worker out of the request path at once; the docs
are then served exactly as before.

```bash
cd apps/docs/edge-worker
npx wrangler delete        # removes the Worker and its routes
```

Or in the Cloudflare dashboard: the `reactiveagents.dev` zone, Workers Routes,
delete every route that points at `reactive-agents-docs-agent-fetch`. After
either way, check that list is empty and run step 1 of Verify again: the files
must still answer 200.

To stop the events but leave the Worker in place, clear `UMAMI_ENDPOINT` in
`wrangler.toml` and run `npx wrangler deploy`: with a setting missing the Worker
only passes requests through.

## Change it

- New client: add a token to a row of `CLIENT_TABLE` in `src/index.ts`, or a new
  row, and a line to the user-agent table in `tests/worker.test.ts`.
- New surface: add it to `surfaceForPath`, add a route in `wrangler.toml`, and
  list it in `wiki/Reference/Umami-Events.md` ("Edge events").
- Tests: `bun run repo test apps/docs/edge-worker`.
