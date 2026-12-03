---
type: reference
tags: [analytics, umami, docs-site]
created: 2026-05-06
updated: 2026-12-02
---

# Umami Events — Docs Site Tracking Catalog

The docs site at `docs.reactiveagents.dev` runs Umami self-hosted at `analytics.reactiveagents.dev` (website-id `4d58acb5-d15f-428c-8e0d-9f992fc5ba91`). On top of automatic pageview + referrer + screen-size data, custom events are emitted by `apps/docs/public/umami-deep.js` (loaded site-wide via `astro.config.mjs`).

This page is the canonical catalog of those events — what they capture, when they fire, and how to query them.

## Events

### `outbound_click`

Fires when a user clicks any external link (anything that isn't `/...` or `#...`).

| Field | Type | Notes |
|-------|------|-------|
| `host` | string | Destination hostname (e.g. `github.com`, `discord.gg`, `npmjs.com`) |
| `path` | string | First 80 chars of destination path |
| `label` | string | Anchor text (first 60 chars), `"(no-text)"` if empty |
| `from` | string | Page path the click happened on |

**Use it for:** measuring which CTAs route to GitHub vs Discord vs npm; identifying high-intent pages that drive repo stars.

---

### `code_copy`

Fires when a user clicks the copy button on any expressive-code code block.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page where the copy happened |
| `lang` | string | Detected language class (`typescript`, `bash`, `unknown`, etc.) |

**Use it for:** finding the most-copied code samples (those are the patterns users actually adopt). High `code_copy` count on `quickstart` confirms onboarding works.

---

### `hero_cta`

Fires when a user clicks the splash hero buttons (currently only on the home page).

| Field | Type | Notes |
|-------|------|-------|
| `label` | string | Button text — "Get Started", "View on GitHub", etc. |
| `variant` | string | `"primary"` / `"secondary"` / `"default"` |
| `path` | string | Page path |

**Use it for:** proving the home page hero is doing its job. Compare `hero_cta` count to home pageviews → conversion rate.

---

### `linkcard_click`

Fires when a user clicks any Starlight `<LinkCard>` (used in the home Start Here grid and elsewhere).

| Field | Type | Notes |
|-------|------|-------|
| `title` | string | Card title |
| `target` | string | Card href |
| `from` | string | Page path |

**Use it for:** identifying which "next step" cards users actually click. If the new "Browse 30+ examples" card outperforms "Migrating from LangChain", that says something about the audience.

---

### `tab_switch`

Fires when a user clicks a tab in any Starlight `<Tabs>` group (Common Patterns on home, install guide tabs, etc).

| Field | Type | Notes |
|-------|------|-------|
| `label` | string | Tab text |
| `group` | string | DOM `id` of the tablist (often empty) |
| `path` | string | Page path |

**Use it for:** seeing whether users explore beyond the default tab. Common Patterns tab distribution shows whether streaming, chat, or gateway is the bigger draw.

---

### `search_query`

Fires 800 ms after a user types in the Pagefind search dialog (debounced, min 3 chars).

| Field | Type | Notes |
|-------|------|-------|
| `q` | string | Query (truncated to 80 chars) |
| `len` | number | Original query length |

**Use it for:** finding terms users search for that have no good landing page. Repeated searches for missing concepts → content gap. Typos in feature names → naming friction.

---

### `search_no_results`

Fires ~1.2s after `search_query` when Pagefind renders a "No results for ..." message for that query (added 2026-09-06 — found via a real docs-site engagement audit that the previous `search_query` event alone couldn't distinguish a successful search from a dead end).

| Field | Type | Notes |
|-------|------|-------|
| `q` | string | The query that returned zero results (truncated to 80 chars) |

**Use it for:** the single most direct content-gap signal on the site — a real visitor searched for something and the docs don't cover it. Prioritize new pages/sections off this list before anything read off `search_query` alone.

---

### `anchor_click`

Fires when a user clicks an in-page heading anchor (Starlight's `#`-prefix copy-link or any in-page `#hash` link).

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `hash` | string | Anchor name |

**Use it for:** detecting deep-share intent. High `anchor_click` count on a section means people are sharing it → that section is reference-worthy and could be its own page.

---

### `scroll_depth`

Fires once per page load when the user reaches 25 / 50 / 75 / 100% of the page. Skipped on pages shorter than ~600px scroll height.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `depth` | number | Bucket reached (25, 50, 75, 100) |

**Use it for:** the classic "did they read it" question. If 100% reach on Quickstart is high but 100% on Production-Checklist is low, the latter is too long or buried.

---

### `feedback`

Fires when a user clicks 👍 Yes or 👎 No on the auto-injected "Was this page helpful?" widget at the bottom of every prose page (skipped on splash hero + 404).

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `vote` | string | `"yes"` or `"no"` |

**Use it for:** the most direct content-quality signal. Sort all pages by no-vote ratio → that's your prioritized improvement list.

---

## Conversion CTA events (added 2026-11-17)

Baseline and rationale: [[2026-11-17-docs-conversion-baseline]]. CTA surfaces (all widths): header star (the header "Get started" button was removed 2026-11-17), the first-screen "Try it" block on getting-started and core guide pages only (`TryIt.astro`, rule in `src/content/try-it.ts`; never on reference, What's New or other release pages), the end-of-page block on every page (`EndOfPage.astro`), the right sidebar on wide screens, and a floating Feedback tab. `placement` values: `header`, `hero`, `tryit`, `endcap`, `sidebar`, `nav`, `content`, plus `panel` and `floating`/`button`/`downvote` where noted. The email address is never sent in any event.

### `star_cta_click`

Fires on any "Star on GitHub" link: header, hero button, end-of-page block, sidebar. Replaces the older `github_star_cta` (still emitted for continuity, deprecated: remove after one release).

| Field | Type | Notes |
|-------|------|-------|
| `from` | string | Page path |
| `placement` | string | `header`, `hero`, `endcap`, `sidebar` |

### `quickstart_click`

Fires on any link to `/guides/quickstart/`, wherever it sits.

| Field | Type | Notes |
|-------|------|-------|
| `from` | string | Page path |
| `placement` | string | `header`, `hero`, `title` (first-screen link in the page title row, since 2026-11-30), `tryit`, `endcap`, `nav`, `content` |

### `install_copy`

Fires when an install-snippet Copy button is pressed (Try-it block, end-of-page block), or when an expressive-code block that holds a `reactive-agents` install command is copied (`placement: "content"`). `code_copy` still fires for every code block as before.

| Field | Type | Notes |
|-------|------|-------|
| `from` | string | Page path |
| `placement` | string | `tryit`, `endcap`, `content` |

### `subscribe_view`

Fires once per page load when a subscribe form first scrolls into view (IntersectionObserver). Denominator for the subscribe conversion rate.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `placement` | string | `sidebar`, `endcap`, `panel` (home page panel) |

### `subscribe_submit` / `subscribe_success` / `subscribe_already` / `subscribe_error`

Fired from the `EmailSubscribe` submit handler: `subscribe_submit` when a non-empty address is submitted, then exactly one outcome: `subscribe_success` (HTTP 2xx, confirmation email sent), `subscribe_already` (HTTP 409: the address is already on the list, or was unsubscribed earlier) or `subscribe_error` (any other status, or network failure `status: 0`).

Changed 2026-12-02: until then a 409 was counted as `subscribe_error` with `status: 409`. For periods before that date, read `subscribe_error` rows with `status = 409` as `subscribe_already`. A 409 means the form and the API work, so it must not inflate the error rate.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `placement` | string | `sidebar`, `endcap`, `panel` |
| `status` | number | `subscribe_error` only: HTTP status, `0` for network failure |

### `feedback_open`

Fires when the feedback modal opens.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `placement` | string | `sidebar`, `endcap`, `floating`, `downvote` (opened by a "No" vote), `unknown` |

### `feedback_submit`

Fires when the feedback endpoint accepts a message (HTTP 2xx). Message text and email are never sent.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |
| `placement` | string | as `feedback_open` |
| `source` | string | `feedback-button` or `page-downvote` (the modal's payload tag) |

### `docs_related_click`

Fires when a link in the end-of-page "Related" block is clicked (`RelatedPages.astro`).

| Field | Type | Notes |
|-------|------|-------|
| `from` | string | Page path the block sits on |
| `target` | string | Destination path |
| `via` | string | `explicit` (frontmatter `related`) or `topic` (fallback by shared `topic`) |

### `home_task_1` to `home_task_10`

Fires when a task-finder entry on the home page is clicked (`TaskFinder.astro`). One event name per entry, numbered in display order.

| Field | Type | Notes |
|-------|------|-------|
| `target` | string | Destination path |

### `whats_new_toggle`

Fires when a visitor flips the "Highlight what's new" switch (page title row, every page, every width). The preference persists in `localStorage` (`ra-whats-new`); OFF hides New/Updated markers only, never stability tags. See [[Docs-Indicators]].

| Field | Type | Notes |
|-------|------|-------|
| `state` | string | `on` or `off`, the state after the click |
| `path` | string | Page path |

## Agent-ready events (added 2026-11-18)

### `copy_page`

Fires on any action in the "Copy page" control in the page title row (`CopyPage.astro`, every docs page). The Open in Claude / Open in ChatGPT links carry `data-ra-self-tracked`, so they do not also fire `outbound_click`: one event per click.

| Field | Type | Notes |
|-------|------|-------|
| `action` | string | `copy` (markdown twin copied), `view` (twin opened), `claude` (Open in Claude), `chatgpt` (Open in ChatGPT). Added 2026-11-30: `agent_prompt` (copy prompt for your coding agent), `mcp_claude_code` (copy `claude mcp add` command), `mcp_cursor` (Add to Cursor deeplink), `mcp_vscode` (Add to VS Code link), `mcp_config` (copy MCP config JSON), `mcp_guide` (link to the docs-MCP install section for Codex and other clients) |
| `path` | string | Page path |

### `agent_prompt_open`

Fires when a visitor expands the "Use this prompt with your coding agent" box on the quickstart (`AgentPrompt.astro`).

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |

### `agent_prompt_copy`

Fires when a visitor clicks "Copy prompt" in the same box.

| Field | Type | Notes |
|-------|------|-------|
| `path` | string | Page path |

## Edge events (added 2026-12-02, not deployed yet)

Sent by a Cloudflare Worker, not by a page script: `apps/docs/edge-worker/` (code `src/index.ts`, deploy and rollback steps in its `README.md`). An agent that fetches `llms.txt`, a `.md` page twin or a skill file runs no JavaScript, so nothing above can see it. The Worker returns the origin response unchanged and then sends the event; a tracking fault cannot change or delay the response. The owner deploys it by hand. Until then, and for any earlier period, there is no `agent_fetch` data.

### `agent_fetch`

Fires once per `GET` of an agent file that the origin answered with 2xx or 304.

| Field | Type | Notes |
|-------|------|-------|
| `surface` | string | `llms-txt`, `llms-full`, `llms-small`, `md-twin` (a `<page>.md` twin), `skills-index` (`/.well-known/agent-skills/index.json` or the legacy `/.well-known/skills/index.json`), `skill-file` (any other file under those two paths) |
| `path` | string | Path of the file, no query string, cut at 200 chars |
| `client` | string | Class of client from the user-agent: `claude`, `openai`, `perplexity`, `google`, `cursor`, `other-ai-crawler`, `other-bot`, `script` (curl, node, python, undici and similar), `browser`, `unknown`. Table: `CLIENT_TABLE` in `src/index.ts` |

Not sent: visitor IP, raw user-agent, cookies, referer, query string. The Worker's request to Umami carries its own fixed user-agent, because Umami drops any event whose request user-agent matches its bot list (it answers `200 {"beep":"boop"}` and stores nothing; checked on the live endpoint 2026-12-02 with the event name `agent_fetch_selftest`, which left one stored test event).

Read it with care:

- Count events, not visitors. Every event shares one Umami session, so visitor and visit figures for `agent_fetch` mean nothing.
- `md-twin` covers only `/index.md` and `/telemetry.md` unless the owner turns on the section routes (a Cloudflare route cannot match `*.md`; see the Worker README, "Markdown twins").
- `client` is a guess from a header the client chooses. Many agent tools fetch with a generic HTTP library and land in `script`; `browser` includes agents that drive a real browser.

**Use it for:** which agent surfaces are read at all, by which class of client, and which skills and pages agents pull most (`path`).

**Funnel query:** per placement, `subscribe_view` -> `subscribe_submit` -> `subscribe_success`; `feedback_open` -> `feedback_submit`; `star_cta_click` and `quickstart_click` per `placement` against pageviews of the same page. Use `get_event_stats`/`get_event_properties` in the Umami MCP.

## Docs navigation and agent-link labels (added 2026-12-02)

### `docs_map_click`

Fires when a link in the "Browse the docs" map is clicked (`DocsMap.astro`; the map is on the home page and the 404 page, as an open grid on wide screens and as collapsed rows on phones). One event name for every link; the group and the page are properties. A map link to the Quickstart also fires `quickstart_click`, as every Quickstart link does.

| Field | Type | Notes |
|-------|------|-------|
| `group` | string | Sidebar group the link sits under, for example `Build` or `Cortex Studio` (names in `apps/docs/src/data/docs-map.ts`) |
| `target` | string | Destination path |
| `from` | string | Page path the map sits on (`/` or the missing path that rendered the 404 page) |

**Use it for:** which sidebar groups the home page sends people to, next to `home_task_*` (task finder) and `hero_cta`.

### `docs_entry_click`

Fires when the header "Docs" link is clicked (`Header.astro`, every page, every width). The home page and the 404 page have no sidebar and no menu button, so on a phone this link and the map are their navigation.

| Field | Type | Notes |
|-------|------|-------|
| `from` | string | Page path |

### `copy_page` fire test (2026-12-02)

The event is defined under "Agent-ready events" above. On a local build served as `docs.reactiveagents.dev`, with requests to the Umami `/api/send` endpoint intercepted, the main button and all 10 menu actions each sent one `copy_page` event with the right `action`; `agent_prompt_open` and `agent_prompt_copy` fired too. Production recorded no `copy_page` in the two weeks before. The code path works, so read a zero as "nobody clicked" (or a blocked analytics script), not as a broken event. The `agent_prompt` and `mcp_*` actions ship with v0.20.0; before it the live site had only `copy`, `view`, `claude` and `chatgpt`.

### Link labels for agent-driven visits

Not events: `utm_source` values on docs links that an agent or a copied prompt hands to a person. Umami records `utm_source` on the pageview, so filter pageviews by it.

| `utm_source` | Where the link is | Set in |
|---|---|---|
| `docs-mcp` | Every docs-site link the docs MCP server returns in a tool result | `packages/docs-mcp/src/server.ts` (`DOCS_ATTRIBUTION`) |
| `docs-copy-page` | The page link in the "Copy prompt for your coding agent" text (`copy_page` action `agent_prompt`) | `apps/docs/src/agent-docs/docs-mcp.ts` (`DOCS_COPY_PAGE_ATTRIBUTION`) |
| `agent-skills` | The "full definitions" docs link in the `reactive-agents` discovery skill | `apps/docs/skills/reactive-agents/SKILL.md` |

Links inside `llms.txt`, `llms-full.txt` and the `.md` page twins carry no label on purpose: agents fetch those per link, and a parameter costs tokens and adds noise to the URLs they cite. An agent that fetches a labelled page without running JavaScript sends no pageview; these labels count the people who open the link.

---

## Query patterns (Umami SQL / dashboard)

Most-shared sections (deep-share intent):
```
SELECT event_data->>'path' AS path,
       event_data->>'hash' AS hash,
       count(*) AS shares
FROM event_data
WHERE event_name = 'anchor_click'
GROUP BY path, hash
ORDER BY shares DESC
LIMIT 25
```

Lowest-rated pages (content quality):
```
SELECT event_data->>'path' AS path,
       count(*) FILTER (WHERE event_data->>'vote' = 'no') AS no_votes,
       count(*) FILTER (WHERE event_data->>'vote' = 'yes') AS yes_votes,
       round(
         100.0 * count(*) FILTER (WHERE event_data->>'vote' = 'no')
         / nullif(count(*), 0), 1
       ) AS no_pct
FROM event_data
WHERE event_name = 'feedback'
GROUP BY path
HAVING count(*) >= 5
ORDER BY no_pct DESC
LIMIT 25
```

Most-copied code samples (real adoption signal):
```
SELECT event_data->>'path' AS page,
       event_data->>'lang' AS lang,
       count(*) AS copies
FROM event_data
WHERE event_name = 'code_copy'
GROUP BY page, lang
ORDER BY copies DESC
LIMIT 25
```

Search gap — queries that returned zero results (real content gaps, not just popular searches):
```
SELECT event_data->>'q' AS query,
       count(*) AS searches
FROM event_data
WHERE event_name = 'search_no_results'
GROUP BY query
ORDER BY searches DESC
LIMIT 50
```

All search queries (popularity, including ones that did find something — use `search_no_results` above for the actual gap list):
```
SELECT event_data->>'q' AS query,
       count(*) AS searches
FROM event_data
WHERE event_name = 'search_query'
GROUP BY query
ORDER BY searches DESC
LIMIT 50
```

Outbound destination ranking (where the traffic actually goes after docs):
```
SELECT event_data->>'host' AS host,
       count(*) AS clicks
FROM event_data
WHERE event_name = 'outbound_click'
GROUP BY host
ORDER BY clicks DESC
```

## Updating

When adding a new event:

1. Implement the listener in `apps/docs/public/umami-deep.js`
2. Add a new section to this catalog with field schema + use-case
3. Bump the file's `updated:` frontmatter

When removing a field, mark it deprecated here for one release before deleting the listener — old data in Umami still references the old shape.

## Privacy

Umami is GDPR-compliant by design (no cookies, no IP storage, no fingerprinting, all data on `analytics.reactiveagents.dev`). All custom event payloads above are non-PII (no user identifiers, only page paths and click destinations). Search queries are stored in plaintext — if a user pastes sensitive content into search, it would be logged. This is consistent with site-search analytics elsewhere.
