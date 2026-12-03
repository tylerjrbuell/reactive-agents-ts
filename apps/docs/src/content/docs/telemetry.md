---
title: Telemetry
type: reference
mixed: true
description: Anonymous run telemetry is off by default. Exactly what it collects if you opt in, what it never collects, and how opt-in and opt-out interact.
topic: observability
---

Anonymous run telemetry is **off by default**. An agent with no telemetry
setting builds no telemetry client, creates no install ID, sends nothing to
`api.reactiveagents.dev` and prints no notice. If you opt in, the framework
sends an **anonymous run report** after each run to help improve model
calibration profiles, and shows a one-time notice per process linking here.
This page is the complete, honest inventory of what that report contains.

Local run observations (used by the opt-in learned calibration tier) are still
written to `~/.reactive-agents/observations` whether or not you opt in; they
never leave your machine. The opt-in community calibration profile is a
separate, receive-only request; see
[Model Calibration](/features/llm-providers/#model-calibration).

This page is about the framework. What the documentation site itself records
when you read it is a separate matter: see [This website](#this-website).

## What is collected (only if you opt in)

Run-shape metrics only — the report is built in
`packages/runtime/src/engine/finalize/telemetry-emit.ts` and its exact type is
`RunReport` in `@reactive-agents/reactive-intelligence`:

- A random per-install ID (UUID — no account, no hardware fingerprint)
- Model ID, tier, and provider name (e.g. `qwen3:4b` / `local` / `ollama`)
- Task **category label** (a classifier output like `coding` — see below)
- Tool **names** used and call counts
- Strategy used, termination reason, outcome, iteration/token/duration totals
- Entropy-trace metrics (numeric signals about run stability)

## What is never collected

- **No prompt or task text** — only the classified category label leaves the
  machine
- **No model outputs, tool arguments, or tool results**
- **No file contents, paths, or environment variables**
- **No API keys**

Reports are signed and sent fire-and-forget to
`api.reactiveagents.dev` (override with
`REACTIVE_AGENTS_TELEMETRY_REPORTS_URL`); a network failure never affects the
run. Runs on the `test` provider never send anything.

## Opting in

Either of these turns it on:

```typescript
// Per agent, in code
ReactiveAgents.create()
  .withReactiveIntelligence({ telemetry: true })
  .build();
```

```bash
# Environment (no code change)
export REACTIVE_AGENTS_TELEMETRY=1     # or "true"
```

## Opting out, and precedence

Precedence, strongest first:

1. `DO_NOT_TRACK=1` (console DNT convention) or `REACTIVE_AGENTS_TELEMETRY=0`
   in the environment: telemetry is off, even over an explicit
   `telemetry: true`.
2. An explicit `telemetry: false` in code beats the
   `REACTIVE_AGENTS_TELEMETRY=1` opt-in.
3. `telemetry: true` (or `{ enabled: true }`) or
   `REACTIVE_AGENTS_TELEMETRY=1` opts in.
4. Nothing set: off.

Opting in or out does not change Reactive Intelligence itself: the entropy
sensor and controller keep working locally; only the anonymous reporting is
affected. The notice prints only when telemetry is actually on (the framework
never claims to send what it does not).

## This website

This section is about `docs.reactiveagents.dev`, not the framework. Nothing here
runs in your agents.

**What the pages load.** Every page loads an [Umami](https://umami.is) analytics
script from `analytics.reactiveagents.dev`, a server the project runs itself. The
script tag is limited to the `docs.reactiveagents.dev` domain. A second script
from this site (`/umami-deep.js`) sends named events through it. The site's own
scripts set no cookies. If the Umami script is blocked or fails to load, every
event call does nothing.

**What is recorded.**

- **Page views.**
- **Clicks on calls to action and navigation**: the Quickstart and Star on
  GitHub buttons, the home page tiles and docs map, sidebar and table of
  contents links, link cards, tabs and outbound links (the destination host,
  the path cut at 80 characters and the link text cut at 60).
- **Copy actions**: a click on a code block's copy button (the page and the
  code language, not the code), the install command, and the Copy page menu.
- **Search**: the query you type into the site search, cut at 80 characters,
  with its length; whether it had no results; and the result you click.
- **Feedback**: the "Was this helpful?" vote with the page path. Opening or
  sending the feedback form, or the newsletter form, records an event with the
  page path and where the form sits. The text you write and your email address
  are not part of these events; the forms post them to
  `api.reactiveagents.dev`.
- **Reading signals**: scroll depth in quarters, time on page, and a 404 hit
  with the referrer cut at 120 characters.

**Links that carry a label.** Links to this site that the docs MCP server
(`@reactive-agents/docs-mcp`) returns end in `utm_source=docs-mcp`, and the page
link in the prompt from the Copy page menu ends in `utm_source=docs-copy-page`.
The label says which of the two a visit came from. It holds nothing about you
or your project.

**Fetches of agent files.** A coding agent that fetches `/llms.txt`, a page's
markdown twin or the skills index runs no page script, so the above does not see
it. Those fetches may be counted at the network edge instead: one event per
fetch with the file path (no query string), the kind of file and a class of
client (for example `claude`, `cursor`, `browser` or `script`). The counter
sends no visitor IP address (it sends a fixed placeholder address) and no raw
user-agent (it sends the class only), and no cookie, referrer or other request
header.
