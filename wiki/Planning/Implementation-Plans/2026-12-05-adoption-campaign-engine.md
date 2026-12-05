---
type: plan
status: draft
created: 2026-12-05
tags: [adoption, distribution, launch, campaign, automation, gateway, mcp, honest-claims]
---

# Adoption campaign engine: a Reactive Agents agent runs the campaign, a human approves what needs a human

**Controlling plan:** [[../2026-11-30-v0.20-launch-campaign]] (tagline, allowed facts, waves A-D, Show HN last; the owner writes the Show HN text). This plan does not replace it: it adds the engine that runs Wave D onward and the feedback loop behind it, and it lists what blocks Wave C.
**Owner request (2026-12-05):** run the campaign autonomously (posting public content to drive trials and feedback) through MCP or APIs, or a growth bot; review the existing adoption plans and pick the best strategy.

## Diagnosis

- **Traffic is the limit, not the page.** Docs: 626 visitors from 2026-11-18 to 2026-12-02, `quickstart_click` 1, `subscribe_submit` 0, 33 GitHub stars. Wave D (small channels, then Show HN) has not started.
- **The goal is users and feedback, not stars.** Stars measure attention. The measure of success is trials (quickstart, `install_copy`, scaffolder runs) and feedback items (issues, Discussions, docs feedback).
- **Evidence on what moves developer tools** (research 2026-12-05, sources in the research section below): a Hacker News post significantly raises stars and forks (18,253-repo diff-in-diff study); AI tools averaged about +121 stars in 24 hours. Developers find tools through blogs, communities and social in roughly equal parts and evaluate by trying them. AI agents fetch Markdown docs and docs MCP far more often than `llms.txt` (97% of `llms.txt` files got no requests).

## Strategy

### 1. No growth bot

Auto-follow, auto-like, auto-reply, engagement pods and star or vote buying are banned on X, Reddit, GitHub and LinkedIn. Hacker News treats coordinated upvotes as a voting ring and has banned AI-written comments since March 2026. Developer communities read fake engagement as a scam or malware signal; a study found 6M suspected fake GitHub stars, mostly on malware repos. For a project whose pitch is "agents you can audit", being caught would cost more than any gain. The engine automates **drafting, scheduling, measuring and answering**, never inauthentic engagement.

### 1b. Browser automation on signed-in accounts (considered 2026-12-05)

- **Posting through a signed-in browser (Playwright) is out.** X permanently suspends accounts automated outside the API. On Reddit, automated posting without approved API access is the bot behaviour its spam rules target, and a banned account cannot be replaced without ban evasion. Hacker News bans bots and generated comments. The account at risk is the owner's own, with its history, which is the asset Show HN and Reddit need.
- **Monitoring needs no browser.** Use official read paths: HN Algolia search API, Reddit RSS/JSON feeds (or the approved API), the Bluesky firehose, GitHub search, and X search only on a paid API tier. The engine watches for mentions and relevant threads ("agent harness", "agent observability", pains from the pain-signal scan) and puts each match in the queue with a suggested reply.
- **Assisted posting is the allowed middle ground.** The agent may open the compose page with the draft and link prefilled in the owner's own browser, and the owner reads it, edits it and clicks post. A human makes every post on those platforms.

### 2. Dogfood: the campaign agent is a Reactive Agents agent

The engine is a persistent gateway agent built with the framework. That makes the campaign itself the demo: every post has a receipt, every publish passes an approval gate, and every week ends with a report the agent wrote from data. "This campaign is run by an agent you can audit; here are its receipts" is honest, and nobody else can say it. Its failures are harness probes: each goes through `rax diagnose cause` and into the backlog.

| Part | How |
|---|---|
| Runtime | `.withGateway()` heartbeat plus cron (daily draft cycle, weekly report); runs as an OS process (`rax serve` / `rax ps`) |
| Publishing | Postiz, self-hosted (AGPL, built-in `/mcp`) as the one MCP tool surface for X, Bluesky, Mastodon and LinkedIn drafts; Dev.to through its REST API (`POST /api/articles`); GitHub Discussions and releases through `gh` / the GitHub MCP |
| Approval gate | `requireApprovalFor(["publish_*"])` on every publish tool not on an auto-publish channel; approval arrives through a channel adapter (Telegram/Signal) or Cortex |
| Truth check | A verifier step checks every draft against the allowed-facts table in the controlling plan: no absolutes, no number without a source, no competitor bashing. A draft that fails is held, never posted |
| Measurement | Umami MCP (`get_website_stats`, `get_event_stats`, `get_website_metrics` referrers) and GitHub stats; UTM tags on every link, so each channel is measured |
| Content sources | changesets and `whats-new`, real run receipts and traces (an "explained failure of the week" from `rax diagnose cause`), `apps/examples`, wiki debriefs and ablations (honest negative results included) |
| Records | each cycle writes a ledger entry: drafts, approvals, posts, links, metrics |

### 3. Which channels may post without a human

| Channel | Mode | Why |
|---|---|---|
| Bluesky, Mastodon | Auto-publish, scheduled, bot label set | Bots are welcome when labelled; likes, replies and reposts only when the account is tagged |
| X | Auto-publish original posts only, "Automated" label, operator named in bio | Automated replies and mentions are spam under X rules; pay-per-use (about $0.015-0.20 a post, unverified) |
| Dev.to (Hashnode if its write API is confirmed free) | Auto-publish canonical-linked articles, after approval for the first 4 | Long-form technical posts; blogs are the top discovery channel |
| GitHub Discussions, release notes, docs `whats-new` | Auto-publish (our own surfaces) | Own channel; the pinned Discussion is a Wave A item |
| Reddit, Hacker News, Product Hunt, LinkedIn | **Agent drafts, owner posts by hand** | HN bans generated comments; Reddit API needs approval and subreddit rules vary; LinkedIn bans automated engagement; PH bans bot promotion |
| Replies on any platform | **Never automated.** The agent drafts suggested replies into the queue; the owner sends them | Replies are where trust is built or lost |

Volume cap: at most 1-3 posts per channel per day, set in config, far below API limits. A kill switch (`killswitches`) stops all publishing.

### 4. Distribution surfaces that need no posting (do these first; they compound)

- **Agent-facing discovery:** register the docs MCP server and an example `serveMCP` agent in the official MCP Registry (`mcp-publisher`), which feeds GitHub's registry. Keep Markdown docs and the docs MCP current; agents read those, not `llms.txt`.
- **Awesome lists and directories:** the submissions kit exists (`wiki/Reference/Distribution/awesome-list-submissions.md`); update it to the current tagline.
- **npm:** search ranks by relevance, downloads and dependents; put the tagline in `packages/reactive-agents/package.json` (it is missing) and set keywords.
- **Templates and examples:** `create-reactive-agent` templates and StackBlitz are the trial path; every post links to a one-minute trial, not the home page.

### 5. Feedback loop (the reason for the campaign)

Weekly, the agent reports: visitors by referrer and UTM, `quickstart_click`, `install_copy`, scaffolder downloads, new issues, Discussions and docs feedback. It drafts triage: each feedback item becomes a labelled issue or a reply draft. Recurring pain feeds the backlog through `surface-high-leverage-work`. The north-star metric is weekly trials, with feedback items second; stars are tracked but never a target.

## Sequence

| Phase | Work | Owner | Gate to next |
|---|---|---|---|
| 0. Settle (this week) | Owner decisions below; Wave A/B leftovers: tagline in the npm description, rewrite the Show HN and Reddit drafts off the retired 4B claim, pinned Discussion, Umami bot segment, annotations, demo GIF of a receipt and `rax diagnose cause` | owner, docs-warden | Launch-campaign gate boxes checked |
| 1. Surfaces | MCP Registry entries, awesome-list PRs, npm keywords, UTM scheme | docs-warden, dx-warden | Entries live |
| 2. Engine v0 | Campaign agent in a separate repo or `apps/campaign` (private; decision below): gateway, Postiz MCP, Umami MCP, approval gate, truth-check verifier, ledger. Dry-run for one week: drafts only, nothing published | gateway-warden + the agent's own code | One week of drafts the owner rates usable; zero truth-check misses |
| 3. Small channels (Wave D) | Auto-publish on Bluesky, Mastodon, X (labelled), Dev.to; owner posts the r/LocalLLaMA and Effect/Bun community drafts | engine, owner | 2 weeks; trials per week rising |
| 4. Show HN | Owner writes and posts from an account with history, Tue-Thu 12:00-13:00 UTC; the agent only prepares the facts sheet and watches metrics | owner | 7-day retro |
| 5. Steady state | Weekly cycle: content from real changes and receipts, report, feedback triage | engine | Monthly review of the north-star metric |

## Owner decisions needed

1. **Tagline.** "Agents you can control, audit and improve." is chosen and live, but the 2026-11-18 landscape doc advised retiring it ("control" is LangGraph's hero word, and "improve" suggests self-improvement claims). Keep it, or switch to "Agents you can audit."
2. **Spec 08 §10** still makes "competitor-bench receipts published" a Show HN precondition, which contradicts the deferred benchmark and the launch campaign. Amend 08 (a ratification event).
3. **Accounts:** do you have Hacker News and Reddit accounts with history? Which X, Bluesky and Mastodon accounts does the agent post as (project accounts, labelled as bots)?
4. **Spend:** an X API budget (pay-per-use) and a host for Postiz (self-hosted; Typefully or Ayrshare are paid hosted alternatives).
5. **Where the engine lives:** a private `apps/campaign` in this repo (dogfoods unreleased features) or a separate repo (keeps credentials and campaign content out of the framework). Recommended: separate repo that depends on published packages, so it also tests the npm install path.
6. **Auto-publish list:** confirm the table in section 3.

## Research (2026-12-05)

Platform rules, schedulers and adoption evidence, with URLs: X developer guidelines and automation rules (docs.x.com/developer-guidelines, help.x.com/en/rules-and-policies/x-automation), X pricing (docs.x.com/x-api/getting-started/pricing), Bluesky bots (docs.bsky.app/docs/starter-templates/bots), HN guidelines and Show HN (news.ycombinator.com/newsguidelines.html, /showhn.html), GitHub acceptable use (docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies), fake stars study (arxiv.org/html/2412.13459v2), HN effect studies (arxiv.org/abs/2506.12643, arxiv.org/html/2511.04453v1), `llms.txt` usage (ahrefs.com/blog/llmstxt-study), Postiz (github.com/gitroomhq/postiz-app, docs.postiz.com/mcp/introduction.md), MCP Registry (modelcontextprotocol.io/registry/about.md), Dev.to API (developers.forem.com/api/v1). Unverified: X prices and write limits (docs conflict), Reddit's Responsible Builder Policy text (mirrors only), LinkedIn tier numbers, the Hashnode Pro requirement.
