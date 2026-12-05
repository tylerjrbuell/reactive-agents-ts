---
type: plan
status: active
created: 2026-12-05
tags: [adoption, distribution, launch, reddit, devto, newsletters, honest-claims]
---

# Adoption sprint: two weeks of hand-run distribution before any automation

**Owner request (2026-12-05):** adoption is the biggest blocker (33 GitHub stars, little docs traffic). Grow eyes and trials now through Reddit, dev.to, social and similar channels, keep the one-shot Show HN in reserve, and come back to the automated campaign engine ([[2026-12-05-adoption-campaign-engine]]) once adoption is growing.
**Evidence:** [[../../Research/2026-12-05-adoption-channels-research]] (channel rules, newsletters, video, ranked actions; subreddit rules there are secondhand, check each sidebar). **Controlling plan:** [[../2026-11-30-v0.20-launch-campaign]] (tagline, allowed facts, Show HN last).

## Where we start (Umami, 2026-11-05 to 2026-12-05)

- 1,773 visitors, but about 252 come from `aocr.org` (likely referrer spam) and the average visit is 18 seconds. Real human traffic is roughly 300 to 500.
- Google sent 283. Every other source sent 1 to 4. Reddit, X, dev.to and Hacker News sent none: no outbound distribution has happened yet.
- Top entry pages after `/`: `/guides/local-models/`, `/guides/whats-new/`, `/guides/choosing-strategies/`, `/cookbook/local-agent-ollama/`. Local-model builders already find us on their own.
- Trials are near zero: `quickstart_click` 5, `install_copy` 3 in the month. More traffic converts poorly unless every post lands on a one-minute trial.

## The message

Traces are table stakes now (VoltAgent, Vercel's agent framework both sell them). The distinct claim is **"when an agent run fails, Reactive Agents tells you why"**: `rax-diagnose cause` on a recorded run. Every post leads with a real failure explained, not with "I built a framework". Facts come only from the allowed-facts table in the controlling plan. Posts are written by the owner (drafts may be prepared, but the published words are the owner's; r/LocalLLaMA and HN both reject generated text).

**Flagship story:** run `01M929DRKC3V0EHR7VMD0YDH9X` from the 0.20.1 cycle. A chat agent kept failing to use a tool it had just found; the trace showed the tool name changed on the wire (`/` became `_`), the schema budget cut it, and the exit gate pinned the wrong tool. Diagnosed from the recorded run, fixed in 0.20.1, pinned by tests. It is true, recent, and shows the product's point.

## Sequence

### Days 1-3: make the landing convert (before any post)

| Item | Owner | Done when |
|---|---|---|
| 60-90s screen recording: a run fails, `rax-diagnose cause` explains it, the fixed run passes. Cut a GIF for the README | owner records; docs-warden places it | GIF at the top of README and docs home |
| One-minute trial path checked from a clean machine: `bunx create-reactive-agent`, keyless or Ollama, first run | dx-warden | A fresh-clone run works with no key and no edits |
| UTM scheme: `utm_source=<channel>&utm_medium=post&utm_campaign=sprint-2026-12` on every link; Umami segment that excludes `aocr.org` | docs-warden | Segment exists; link table in this plan |
| Rewrite the stale drafts in `wiki/Reference/Distribution/` off the retired 4B claim, around the flagship story | main thread drafts, owner rewrites in own words | Drafts pass the allowed-facts check |
| npm description and keywords carry the tagline | runtime-warden | `npm view reactive-agents description` shows it after the next release |

### Week 1: one strong story, the best-fit audiences

| Day | Channel | What |
|---|---|---|
| 4 | Docs blog + dev.to (canonical URL to docs) | Flagship post-mortem, 1,200-1,800 words, code and trace excerpts, tags `typescript`, `ai`, `opensource`, `debugging` |
| 4 | Ollama README pull request | Add Reactive Agents to "Community Integrations > Frameworks & Agents" (LangChain.js and LlamaIndexTS are listed) |
| 5 | r/LocalLLaMA | The finding as a post (local-model failure modes and how the run explains itself), link last. Check karma minimum and Rule 4 first; answer every comment for 3-4 hours |
| 5-6 | Effect Discord showcase | A design note: the kernel as Effect services, typed run ledger. Aim for "This Week in Effect" |
| 6 | Changelog News (submit form), Console.dev (hello@console.dev, beta listing) | One-paragraph submission linking the post |
| 7 | Personal network | Ask 10-20 developers to run the quickstart and report one friction point (not to star) |

### Week 2: widen, still by hand

| Day | Channel | What |
|---|---|---|
| 8 | r/LLMDevs | Variant of the story aimed at people building agents in production |
| 9 | r/AI_Agents weekly project thread | Short entry with the GIF |
| 9 | Hacker News, regular submission (not Show HN) | The flagship blog post as a link, posted 12-17 UTC; the owner answers comments. The Show HN stays unspent |
| 10 | r/typescript or r/node (whichever sidebar allows it) | The Effect-TS design angle, not the AI angle |
| 10 | JavaScript Weekly / Node Weekly | Reply to an issue email with the post and release notes |
| 11-14 | Reddit and GitHub Discussions of adjacent projects | Answer 5-10 "how do I debug my agent" threads with real help; link only when it answers the question |
| 14 | Retro | Read the numbers below; pick the next two weeks |

The same 60-90s recording goes to X, LinkedIn and YouTube Shorts at no extra cost. LinkedIn outperforms X for developer referrals in 2026 data; Bluesky is far behind. No evidence was found that TikTok drives dev-tool installs, so no TikTok-specific work.

### Skip for now

r/opensource (bans AI projects since 2026-10-24), AI-tool directories (non-developer audience, often paid), Hashnode, Lobste.rs (invite only), Product Hunt (a one-shot; save it for the Show HN week), any bot, vote ring, star exchange or browser-automated posting.

## Measures

North star: **weekly trials** (`quickstart_click` + `install_copy` + scaffolder runs). Then feedback items (issues, Discussions, docs feedback), then stars per day. Read per channel through UTM. A channel that brings visits but no trials gets a different landing link, not more posts.

| Measure | Start (30 days to 2026-12-05) | Two-week target |
|---|---|---|
| Trials | 8 a month | 30 in the sprint |
| Feedback items | ~0 external | 10 |
| GitHub stars | 33 | 100 |
| Human docs visitors | ~300-500 a month | 1,500 in the sprint |

Targets are guesses to check against, not promises; the retro resets them from the data.

## After the sprint

When trials grow week over week, resume [[2026-12-05-adoption-campaign-engine]] (the advocate agent, narrowed: fixed checks, an advisor model, shadow mode, staged trust). The Show HN goes out once the flagship story has proven which framing lands and the trial path converts.

## Owner decisions

1. Reddit and HN accounts: which ones, and do they meet karma minimums?
2. Approve the flagship story (run `01M929DRKC3V0EHR7VMD0YDH9X`) and the message.
3. Time budget: the plan needs about 25-35 owner hours over two weeks (writing, recording, replying).
