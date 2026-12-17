# Reactive Agents — Roadmap

> **Last updated:** 2026-12-16 (v0.21.0 released 2026-12-11; v0.20.1 released 2026-12-05; v0.20.0 released 2026-12-03).
> **Agents you can control, audit and improve.**

This roadmap is the public-facing milestone tracker. The internal authoritative direction lives in `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md` (program sequencing + convergence rulings) over `wiki/Architecture/Specs/08-AGENTIC-OS-NORTH-STAR.md` (product-arc content, v6.0). When they disagree with this doc, the specs win and this doc is out of date — open an issue.

**Live board:** [github.com/users/tylerjrbuell/projects/1](https://github.com/users/tylerjrbuell/projects/1)

---

## Where we are today (v0.21.0 released)

- **On `dev` since v0.21.0 (unreleased, ships in the next release).** **Two BREAKING upgrade notes:** (1) the slim install (#310): `ollama` (the local default), `@anthropic-ai/sdk`, `openai`, `@google/genai`, the six `@opentelemetry/*` packages and `@reactive-agents/observe` are now optional peer dependencies, so you install the SDK for the provider you use; (2) the MCP SDK v2 move (#347): `@modelcontextprotocol/sdk` is replaced by `@modelcontextprotocol/client` and `/server` `~2.4.0`. A tool batch where any gated call is denied also now runs none of its tools, and a throwing or timed-out `.withHook()` hook blocks unless `onFailure: "ignore"`. The migration table is in the generated `CHANGELOG.md` section for the next release and in `apps/docs/src/content/docs/guides/whats-new.mdx`. Also on `dev`:
  - AI SDK 6 (`LanguageModelV3`) accepted by the `"ai-sdk"` provider; a composable provider fallback chain (`withProviderFallback`); a `NO_REPLY` silent-completion protocol for the gateway and channels; four `RunLedger` eval dimensions with a `rax eval gate` for your own suites; OpenTelemetry GenAI (`gen_ai.*`) attributes in `@reactive-agents/observe`.
  - **MCP v2 is only half of GH #328.** The A2A v1 half is deferred to Arc 3, which has not started.
  - **Resource meter and `thinHarness()` (experimental, opt-in).** `.withHarness({ resourceMeter: true })` adds one short line per iteration. It **failed the Lift Rule**: the gate verdict was underpowered, booked as inconclusive and unpinned in the improvement ledger (GH #329). It is not a recommended default and ships so others can reproduce the ablation.
  - **Per-model reliability matrix** (#316, partial): five measured models (`qwen3:4b`, `qwen3:14b`, `gemma4:e4b`, `cogito:8b`, and a `claude-haiku-5-5` row run with `--context-tier frontier`). Two default models, `claude-sonnet-4-6` and `gpt-4o-mini`, are unmeasured and the page says so.
  - Child-failure stream invariants pinned by tests; `rax run --agent` keeps agent-file `AgentConfig` settings and exits `2` on unsupported fields; `withObservability()` and `withDurableRuns()` merge options across repeated calls.
  - Fixes: the `manage-agents` throttle no longer blocks `list`/`steer`/`await`/`stop` on the same child; a corrupt improvement ledger now fails instead of being overwritten, and an underpowered verdict books as inconclusive; `crypto-price` knows `XNO`.
  - Cleanup: the unexported `iterateUntil` prototype is removed (Reflexion keeps its inline loop). Builder withers (#213, partial): batch 2 is done; batches 3 and 4 remain (19 silent withers, 8 + 11, per `wiki/Architecture/DEBT-REGISTER.md` row B3).
  - Pending changesets in `.changeset/` are the authoritative list.
- **v0.21.0** (released 2026-12-11): more ways to reach a model, a hard cost ceiling, and sub-agents a parent can manage. A native Amazon Bedrock provider for Claude models (`.withProvider("bedrock")`, SigV4 signing built in, no AWS SDK dependency; embeddings and non-Claude models not supported) and a Vercel AI SDK bridge (`.withProvider("ai-sdk", { model })`, `LanguageModelV2` only in this release, no embeddings). An opt-in strict cost ceiling (`.withBudget({ costLimit, strict: true })`) that prices each model call before it runs. Background sub-agents with a `manage-agents` tool (list, steer, stop, await), `RunHandle.children()`/`child(id)`, read-only child access and a per-child model and tool policy. Steering now reaches plan-execute, reflexion and tree-of-thought. Opt-in prompt-cache knobs (Anthropic 1-hour TTL, OpenAI `prompt_cache_key`), proxy environment variables honoured by provider and tool calls, and a set of outcome fixes (a failed delegation no longer satisfies a required tool; an answer that says the task is not done ends as an abstention; a reply cut off at the output budget reports `max_tokens`). Details: `CHANGELOG.md` and `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **v0.20.1** (released 2026-12-05): steering and receipts. A live run can be steered (`RunHandle.steer(text)`, `agent.steer(runId, text)`) with an optional typed source (`SteeringSource`, `ChannelSteerQueued` event); `run_agent` over MCP returns a minimal result and the caller asks for more per call (`include`, `format`); Cortex-reported runs carry `config.snapshot` so "Continue in chat" keeps the agent's real config; a finished run publishes `RunReceiptRecorded`; `metadata.iterations` now equals the number of model calls. Details: `CHANGELOG.md` and `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **v0.20.0** (released 2026-12-03): agents that travel and run as processes. A portable agent file on Oracle's Open Agent Spec (`loadAgentFile`, `rax run --agent`), an OS-process contract for `rax run` (signals, exit codes, JSONL events), any agent served as an MCP server over stdio or HTTP with OAuth resource-server mode (`agent.serveMCP()`, `rax serve --protocol mcp`), MCP OAuth sign-in for remote servers, a docs MCP server so coding agents build with the framework (`@reactive-agents/docs-mcp`), and one per-user provider-key store shared by `rax keys`, Cortex and builder code (`useStoredKey`). Shipped with a security review of every new network and key path; untrusted agent files need `--trust-file` to run commands, read env values or report telemetry. Upgrade notes cover new `rax run`/`rax serve` exit codes, `build()` failing on an MCP server that cannot connect, and Cortex data moving to `~/.reactive-agents/cortex`. Details: `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **v0.19.1** (patch, released 2026-11-20): Code Action now runs from an npm install (the sandbox worker is built into `dist`), npm installs apply the Docker sandbox seccomp profile, and `@opentelemetry/api` is pinned to stop peer warnings. Patch releases are listed in `CHANGELOG.md`.
- **v0.19.0** (released 2026-11-20): opt-in defaults and honest outcomes. Anonymous run telemetry is opt-in (`.withReactiveIntelligence({ telemetry: true })` or `REACTIVE_AGENTS_TELEMETRY=1`; `DO_NOT_TRACK` always wins); learned and community calibration are opt-in; output is quiet when stdout is not a terminal; a failed run ships `output: ""` with the cause on `result.error`, and every finished run carries `result.outcome`; messaging channels reject unknown senders by default and route to any agent; durable runs can be stopped and continued. Breaking changes (including removed `gh-cli`/`git-cli`/`gws-cli` and namespaced sender keys) are listed in `apps/docs/src/content/docs/guides/whats-new.mdx`. Alongside it, a docs and first-run readiness pass: a keyless first-run smoke test for every scaffold template, evidence-checked stability tiers (`reference/stability`), and a launch README and landing page that state only verified claims.
- **v0.18.0** (released): workspaces and per-run scope (`.withTools({ workspace })`, `agent.run(task, { workspace })`, per-agent document stores, per-run meta-tool stores), skills discovered in the run's workspace with mid-run `activate-skill`, `.withTools({ maxCallsPerTool, riskLevels })`, images reaching OpenAI/LiteLLM/Ollama/Gemini models, `toolChoice: "required"` and per-request `thinking`, one `ChatEngine` behind `agent.chat()`/`agent.session()`, durable tool-effect records (`.withDurableRuns()`), and opt-in act-or-answer. Breaking changes are listed in `apps/docs/src/content/docs/guides/whats-new.mdx`.
- **v0.17.0** (released): typed judgment across Jev, LLM emulation, and local Ollama (`agent.judge()`, `agent.judgeRank()`); budgets covering strategy switches and streamed runs; OAuth 2.1 client for remote MCP servers; explicit `agent.serveA2A()`.
- **v0.16.0** (released): a harness control surface (`.withHarness({...})`, typed config > env var > default), richer chat/session controls (`withToolIntent`, `verifyCitations`, session `onOverflow`), an opt-in lightweight tool index for large tool catalogs, a small tool-authoring toolkit (`defineToolset`, `boundedMap`, `searchThenFetch`/`resolveThenRetrieve`, `withToolObservability`), and a broad correctness sweep: `LLMRequestCompleted` finally has a producer (nine downstream consumers were silently starved), cache-token accounting now works across all four cloud/local providers instead of Anthropic-only, and a kernel lifecycle-hook audit closed three gaps (missing `bootstrap`-`after`, `think` firing on tool passes, missing kernel `observe`).
- **v0.15.0** (released): a security fix (`.withApprovalPolicy({mode:"block"})` was previously an inert switch — a `requiresApproval` tool ran unattended), plus a cluster of correctness fixes found in live-model QA and dynamic OpenAI-compatible provider config.
- **v0.14.0** (released): the audit's façade closed — tool policy enforced at the shared execution choke point on every strategy, abstention honest on all eight strategies, sub-agents fork into the parent fiber tree, `result.receipt` and the process model (`inspect()`/`fork()`/`rax ps`/`rax attach`) shipped.
- **Neither v0.15 nor v0.16 was a planned milestone release.** Both were interim cuts driven by dogfooding and release-prep verification, same as the note in the previous revision of this doc predicted for v0.15 — it turned out true for v0.16 too. **The tool-boundary enforcement milestone ("The Boundary & The Gate") has not started.** This is not a setback: the fixes that landed instead (harness control surface, cost/tracing accuracy, tool index) are real, shipped value: the pattern just means this doc's old pinning of milestones to version numbers was a guess that didn't hold, so milestones are no longer pinned to version numbers and are sequenced by ranked leverage instead.
- **Still owner-gated: a third-party benchmark score.** τ-bench's adapter/loader/pass-k code exists, but no τ-bench report is in `wiki/Research/Harness-Reports/` as of 2026-11-30, so the carried-forward "Proof" item below is still open.
- **v0.20 local-model proof (2026-11-30, `wiki/Research/Harness-Reports/2026-11-30-v0.20-local-model-proof.md`):** a pre-registered comparison of RA's default path against a plain tool loop given the same prompt, tools and sampling, on three multi-step file tasks with deterministic graders and two small local models (`qwen3:4b`, `cogito:8b`). By the rule written before the run, the result is **no claim of difference** at this sample size, and the harness used more tokens than the plain loop. A follow-up will be pre-registered as a new run (more runs per arm on `cogito:8b`, uncontended host), not added onto this one; pass-rate figures are published once that run settles.

**What we learned (and publish honestly):**
- Heavy strategies (reflexion / tree-of-thought / plan-execute) show no quality lift over the reactive kernel on our benches at 3–15× local cost. Documented as frontier/niche options.
- Two more mechanisms cleared or failed the project's own lift rule in the v0.16 cycle: `_enableMemory`/`_enableMemoryConsolidation` (REWORK, stay opt-in — real lift but too much token overhead, or a ceiling effect with zero lift) and `RA_STABLE_TOOL_SURFACE` (REMOVED, +66.5% billed overhead vs a 15% ceiling). The discipline of measuring before defaulting-on keeps paying off — see `wiki/Architecture/DEBT-REGISTER.md` for the full ledger.
- The defensible strengths are unchanged from v0.14: agents that work on local models (per-model calibration, healing pipeline, tier-adaptive context), the local flight recorder (replay + diagnosis CLI, no SaaS), and the durable run rail (crash-resume, HITL, resumable streams).

**Traffic signal (2026-09-06, Umami all-time — `wiki/Reference/Umami-Events.md`):** 2,144 visitors / 2,983 views since tracking began, 82% bounce rate, 15s average session — an early-stage, mostly drive-by audience, not a strong statistical sample, but directionally useful. After the home page and quickstart, the highest-traffic content is `/guides/reasoning/` and `/guides/local-models/` (tied), `/cookbook/agent-tool-calling-mcp/`, `/guides/durable-execution/`, and `/guides/choosing-strategies/` — real interest already exists in local-model reliability and MCP tool integration specifically, which was direct external validation for the MCP server surface that shipped in v0.20. `/features/a2a-protocol/` traffic is comparatively modest, which argues for *not* pulling the multi-agent milestone ("The Team") forward ahead of the leverage-ranked order below. Two things worth fixing independent of any release: this pass found `code_copy` tracking had been silently broken since 2026-05-06 (selector never matched expressive-code's real DOM — fixed, `797487ad`) and `github_star_cta` fired exactly once, all-time, despite 190 home-page visitors — the hero-to-star conversion is worth a look, though it's a content/marketing question, not an engineering one, so it isn't sequenced as a numbered release below.

---

## The path to v1.0 (v0.14 → v1.0)

North star: **runs are processes, execution history is inspectable, trust is a type, the runtime learns the model it drives, and every consenting run improves the platform.** Full detail: `wiki/Architecture/Specs/08-AGENTIC-OS-NORTH-STAR.md`.

Releases below are sequenced by **ranked leverage**, not a fixed milestone-per-version mapping — a lesson from this doc's own drift: v0.15 and v0.16 were both supposed to deliver the tool-boundary enforcement milestone, and both correctly deferred it when higher-leverage dogfooding work showed up instead. This revision names what's actually ready to ship next, in the order the evidence supports.

**Foundation track (not version-pinned): Phase 2 — effect-facade modernization.** The 2026-10-22/23 Quality & Scalability Program completed (13 PRs: mechanical CI locks, six monolith decompositions, all four facade families Effect-native at the module boundary) and its readiness checkpoint records Phase-2 as READY with a per-site continuation map. Phase-2 tranches (D3 error-tagging tranche 2, D4 service-tag prewiring) are deliberately **near-invisible**: no behavior or output changes without the ablation gate, and the one user-perceivable item (public-surface modernization) is major-version-gated by explicit decision (#288). Sequenced as capacity allows, alongside the releases below. Plan: `wiki/Planning/Implementation-Plans/2026-10-23-phase-2-effect-modernization.md`.

### Carried forward — "Proof" — clear the oldest open promise
Originally scoped as v0.17 and not shipped in it (v0.17 shipped typed judgment and budget/connection work instead). The v0.14 launch gate has had one item stuck `⏳ owner-gated` since then: **published third-party bench receipts.** The next release that takes this on clears it.
- **Run τ-bench.** `packages/eval`'s adapter/loader/pass-k code plus the vendored airline+retail data have existed since before v0.15 and have zero reports in `wiki/Research/Harness-Reports/` (re-verified 2026-09-03). Run it, publish the number — good, bad, or mixed — same honesty discipline as every other published figure in this repo.
- **4 new `packages/eval` dimensions (landed on `dev`, unreleased):** Context Efficiency Ratio, Verification Cost Overhead, Trajectory Recovery Rate, Memory Hygiene Index, built as projections over `RunLedger` (no new instrumentation), with a BYO `rax eval gate` on the same report shape. They ship in the next release; no third-party benchmark number depends on them yet.
- **Show-HN gate (updated 2026-11-17 by owner decision):** the third-party benchmark is deferred. Launch waits on launch readiness instead: true and consistent docs and READMEs, a keyless first run that works for a stranger, and a clean recorded golden run on the home page. The τ-bench receipt stays on this list as the way to close the third-party-proof gap, but it no longer blocks the launch.

### Carried forward — "The Boundary & The Gate" (enforcement at the tool boundary)
v0.18 to v0.20 shipped other work instead (workspaces and run scope, opt-in defaults and honest outcomes, portable agents and MCP serving; see "Where we are today"). The scope below is still the next governance step; the release that takes it on is not yet pinned:
- **Enforcement at the `ToolService` boundary itself.** `allowedTools`/`forbiddenTools` + the contract deny-list already gate every reasoning path (landed v0.14); this pushes the check into `ToolService.execute` so *non-reasoning* callers inherit it too, plus **approval** and **per-tool budget** enforcement at that same boundary, `IdentityService.authorize()`, and the audit log.
- **Config truthfulness:** unknown builder options rejected loudly; inert combinations warned; the builder never lies.
- **BYO eval gate:** `rax eval gate` runs on user suites from any npm install, on a unified report shape in `packages/eval`, and the four new dimensions landed with it on `dev` (unreleased).
- **HS-236 (filed 2026-09-03, not built):** with no `.withRequiredTools()`/`TaskContract` declared, the framework has *no gate of any kind* on tool use — fully permissive by design. A free static-regex heuristic over deliverable phrasing (not an LLM call) is the proposed direction; scope undecided. This is a natural companion to the boundary work above — evaluate it here, don't build it speculatively before then.

### Carried forward — "Local-Tier Efficiency" — cluster of evidence-gated wins
Planned for v0.19 and not taken by v0.19 or v0.20, so the cluster stays open for the release that takes it on. Of the original three items, the MCP server surface shipped in v0.20: `@reactive-agents/mcp-server`, `agent.serveMCP()`, `rax serve --protocol mcp`, OAuth resource-server mode (see "Where we are today"). The two left are each individually cheap and blocked on the same discipline: measure before defaulting on.
- **Context-budget tuning** (`D-2026-07-30-I`, DEBT-REGISTER): `predictNumCtx`'s demand-driven context-bucketing is fully built and wired to nothing. Owner-gated pending a before/after ablation — the register explicitly warns against a speculative spot-fix. (Its sibling `D-2026-07-30-H`, the inverted `mid`/`local` tool-result preserve budget, was resolved 2026-10-13: `local` moved from 4000 to 1200 chars.)
- **`goal_state` lift measurement** (`D-2026-07-28-C`): wired 2026-09-05 (plan-execute composite steps recite sibling-step titles as remaining sub-goals), live-verified end to end against a real ollama model, but the cross-tier lift has not been measured. The register's own planner note: a future ablation should hand-construct the `Plan` directly rather than rely on a local model's planner naturally choosing `composite` steps.

### Direction — where the program is heading next
Set by the owner after v0.20. Not version-pinned and not dated; sequencing rulings live in `09-UNIFIED-PROGRAM.md`, and the matching amendment is proposed but not yet ratified there, so the spec wins if the two drift.
- **Reactive Agents as a runtime for agents, not only a library.** An agent is something you load, run and serve, not only code you embed. The first pieces shipped in v0.20: the portable agent file, the OS-process contract for `rax run`, and serving any agent over MCP (and A2A, since v0.17). Further pieces (for example a single-executable `rax build`) stay planned until they ship.
- **A coding agent built with Reactive Agents, aimed at `ollama launch`.** A product composed on the framework's generic primitives, the way Cortex is. The harness stays domain-neutral: a capability other agent domains would also want (file edit/patch, compaction, checkpoints, a terminal renderer of the event stream, an approval contract) goes into `packages/*` as a generic primitive; coding-only choices (tool selection, prompts, defaults, repo-map heuristics) stay in the coding agent.
- **Adoption.** Coding agents build with the framework through the docs MCP server (`@reactive-agents/docs-mcp`, shipped in v0.20). Launch claims about local models wait on measured proof: the v0.20 local-model proof found no significant difference at its sample size, and the pre-registered follow-up comes before any lift claim.

### Planned — "The Team" (agents that work together across processes and machines)
Not started; none of these shipped in v0.20.x (which took the portable-agent, MCP-serving and steering work instead). v0.20.1's `SteeringSource` kind `a2a` is a label on steering messages, not the A2A transport work below.
- A2A last mile (executor bridged, server actually started, real SSE) → cross-machine agent collaboration.
- Sub-agent events propagate to the parent bus (observable teams; Cortex team topology).
- Orchestration durability moved onto the RunStore rail (workflow crash-resume).
- MissionBrief / UpwardReport as typed primitives; parents verify child receipts (trust chain).
- Orchestration pattern breadth ships **behind the multi-agent bench** — no headline without lift evidence.

### Planned — "The Flywheel" (consenting runs improve calibration for everyone)
- Healing outcomes feed learned aliases back into calibration; auto-calibration for unknown models (probe → community profile → generic).
- Skill/capability contribution to the community API (opt-in, transparent) — the substrate adapter.
- Commons transparency contract enforced: published payload schema, open aggregate data, first-run notice, never content/PII.
- Harness packages with attached eval receipts; verifiable self-improvement (replay-validated, gate-passed, ledgered) — the capstone, last.

### v1.0 — Polish & Release
- Every milestone gate re-run on the integrated codebase; every dead seam wired or deleted (zero declarative debt — `wiki/Architecture/DEBT-REGISTER.md`'s ratchet at zero open items).
- `README.md` states only validated claims; 8-pillar artifact table complete.
- This doc rewritten: what shipped, what was deferred, what was killed and why.

---

## Strategic positioning

The framework's defensible value, per empirical evidence:

- **Local-first reliability** — per-model calibration + live community profiles, capability-signal routing, healing pipeline, tier-adaptive context. Same agent code on a 4B Ollama model and a frontier model.
- **Control** — developer-overridable harness (`.compose()`/`.withHarness()`), killswitches, pause/resume/stop/inspect/fork today. Enforcement at the tool boundary ("The Boundary & The Gate" above) is still planned, not shipped.
- **Observability** — default-on traces, replay + diagnosis CLI, OTel export, and (as of v0.16) accurate cache/billed-token accounting across every provider — all local, no SaaS coupling.
- **Honesty** — we publish our own overhead numbers, negative results, and our own audit's façade findings; claims scope per `01-RESEARCH-DISCIPLINE.md` Rule 11. The receipt (v0.14) makes this a runtime feature, not just a culture; the carried-forward "Proof" item would extend the same discipline to third-party benchmark exposure. The v0.20 local-model proof was published with its pre-registered rule and a no-difference verdict, not a headline.

What we do **not** yet have:
- Named production users / case studies (v0.14 launch began this; still open).
- Third-party-hosted benchmark validation — the carried-forward "Proof" item above exists to close this.

---

## How to track progress

- **North star** — `wiki/Architecture/Specs/08-AGENTIC-OS-NORTH-STAR.md` (direction, milestones and their gates)
- **Canonical debt ledger** — `wiki/Architecture/DEBT-REGISTER.md` (every open item, evidence, and the gate that keeps a fix fixed)
- **Decision records** — `wiki/Decisions/`
- **Hot cache** (`wiki/Hot.md`) — current working state
- **Implementation plans** — `wiki/Planning/Implementation-Plans/`
- **Evidence artifacts** — `wiki/Research/Harness-Reports/`
- **Release tags** are pushed from `main` by the maintainer; `publish.yml` publishes on the tag push; CHANGELOG entries are authoritative

*Roadmap is rewritten on major releases or strategic shifts — not per commit.*
