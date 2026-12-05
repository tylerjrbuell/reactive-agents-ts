---
type: decision
status: accepted
created: 2026-12-05
tags: [adoption, strategy, feature-freeze, positioning, leverage]
---

# Feature freeze: the project focuses on adoption and market leverage

**Decided by:** owner, 2026-12-05. **Plans it governs:** [[../Planning/Implementation-Plans/2026-12-05-adoption-sprint]] (now), [[../Planning/Implementation-Plans/2026-12-05-adoption-campaign-engine]] (after the sprint). **Parks:** [[../Planning/Implementation-Plans/2026-12-05-v0.20.2-backlog]].

## Context

- The project's goals, in the owner's words: (1) learn harness engineering (met); (2) offer builders something not available elsewhere, solving real pain, as a composable TypeScript agent framework; (3) eventually build a high-leverage product or service on it (Dispatch is one start) that dogfoods the framework and uses local models in ways other harnesses cannot.
- Adoption is the blocker: 33 GitHub stars, roughly 300-500 human docs visitors a month, near-zero trials, no outbound distribution yet.
- Market reading ([[../Research/2026-11-18-agent-harness-market-landscape]], [[../Research/2026-12-05-adoption-channels-research]]): tracing, durable resume, MCP, many providers and human-in-the-loop are table stakes, sold by well-funded TypeScript competitors. Competing on breadth is not winnable solo. Two claims remain unowned: a deterministic, zero-token answer to "why did this run fail, harness or model?" (`rax-diagnose cause` / `attribute`), and small local models made reliable in TypeScript (proven demand: Forge, Python, 687 HN points). The second has no published with/without number yet.

## Decision

1. **Freeze feature work.** The v0.20.2 backlog is parked: deferred steering, meta-tool budget, cache churn, A/B spikes, new mechanisms. In-flight work is finished to a clean, green state or parked in the backlog doc.
2. **Work that continues:** bugs that block a user or adoption (install path, quickstart, first run, docs truth), and performance or reliability bottlenecks a new user would hit.
3. **Focus:** adoption and the project's leverage. Lead the public story with the unowned claim: a real failed run, explained.
4. **Decide the framework's future by evidence, not feel.** Run the adoption sprint with a rule set before measuring:
   - fewer than about 10 trials plus feedback items after 3 posts in the best-fit channels: downsize to a personal lab;
   - interest centres on diagnosis ("does this work with my framework?"): make `trace` / `replay` / `diagnose` read other frameworks' runs (OpenTelemetry traces from the Vercel AI SDK, Mastra, OpenAI Agents, LangGraph), so their users become our market;
   - builders try the framework itself and return feedback: keep the framework as the product.
5. **Build the proof we lack:** a labelled set of failed runs and the rate at which `rax-diagnose cause` names the right cause. Publish the number honestly, whatever it is.

## Consequences

- Release cadence slows to bug-fix patches.
- Main-thread and warden time goes to the trial path, docs conversion, the flagship story, distribution and the diagnosis proof.
- The product direction (a service or agent built on the framework) is chosen after the sprint retro, from what the market responded to.
