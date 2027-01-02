---
type: design-spec
status: ratified
created: 2026-12-01
tags: [ontology, glossary, docs, dx, harness, kernel, terminology]
---

# Reactive Agents ontology: one name per concept, everywhere

**Owner direction (2026-12-01):** align the ontology of Reactive Agents and its harness/kernel framing across public and internal docs, properly defined and interwoven, for efficiency, consistency and DX. No separate brand name for the harness yet ([[../../Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation|claims wait for verified results]]).

**Evidence:** terminology audit 2026-12-01 (public docs, skills, READMEs, AGENTS.md, specs 08/09, harness north star, code exports). Headline problems:

- **"Harness" means four things**: the whole framework (README tagline), the stack minus provider clients (`stability.md:44`), the meta-loop (`architecture.mdx:49`), and the tag/hook bus (`HarnessPipeline`).
- **"Kernel" means three things**: one step (`ThoughtKernel`), the ReAct strategy, the whole Contract→Projector DAG (09:27).
- **`Phase` is exported twice** with different types: 12 lifecycle strings (`core/src/services/harness-types.ts:13`) and the kernel step function (`reasoning/src/kernel/state/kernel-state.ts:1278`). "12-phase" names both the runtime engine and the kernel runner.
- **"Exit gate"** is the run-ending decision in code and docs, and an arc milestone in spec 08; the same gate is also "terminal gate" and "terminal verify gate".
- **"Reasoning pass"** is used for a model turn (`index.mdx:126`) while v0.19 docs define iterations as turns summed across passes.
- Internal jargon in public pages: "M9 mechanism", "meta-loop", "Actuators", "Wave A–D", "Arc 1", bare "ICS", "ablation".

This spec is the single source for terms. Higher docs (08, 09, harness north star) are amended to use it; changing this spec is a ratification event.

## The model in one picture

```
Reactive Agents (the framework)
└─ Builder ── builds ──> Agent
                          └─ runs a Task as a Run (or a Chat as Turns in a Session)
                              └─ Runtime: the run lifecycle (12 lifecycle phases)
                                  └─ Harness: everything that governs the model work in a run
                                      ├─ Strategy: decides how many kernel passes and in what shape
                                      │   └─ Kernel: the one reasoning loop
                                      │       └─ Iteration: one model turn, built from kernel capabilities
                                      │           sense · comprehend · attend · recall · reason · decide · act · verify · reflect · learn
                                      ├─ Context: projection, context profile, compaction, tool surface (allocator, disclosure)
                                      ├─ Guards and gates: guards per iteration; approval gate; the exit gate ends the run
                                      ├─ Reactive Intelligence: the controller that watches signals and intervenes
                                      └─ Verification, judgment, grounding
Observability spans all of it: events, traces, receipts, rax-diagnose. Cortex is the local studio; rax is the CLI.
```

## Definitions

Each entry: **term** (code name) — definition. *Not:* what it is easily confused with. *Retire:* synonyms to stop using.

### Product and building

- **Reactive Agents** (`reactive-agents`, `@reactive-agents/*`) — the open-source TypeScript framework for building agents. Its core is the harness. *Retire:* "agentic OS" in public text (internal arc name only), "agent harness" as the name of the whole product (the harness is part of it; see open decision 1).
- **Builder** (`ReactiveAgents.create()`, `ReactiveAgentBuilder`) — the typed, chainable configuration API (`.withTools()`, `.withPersona()`, …) that produces an agent.
- **Agent** (`ReactiveAgent`) — a built, runnable instance. It runs tasks and chats.
- **Runtime** (`@reactive-agents/runtime`, `ExecutionEngine`, `ChatEngine`) — the layer that executes agents: services, layers, the run lifecycle. *Not:* the harness (the runtime hosts it).

### Units of work

- **Task** (`Task`) — what the agent is asked to do.
- **Run** (`runId`, `RunHandle`) — one execution of a task, start to terminal outcome. Has exactly one outcome (success, partial, failed, aborted).
- **Session / turn** (`ChatEngine`, `CurrentTurn`) — a chat session is a sequence of **turns**; a turn is one user message and the agent's reply (a turn may contain a run).
- **Pass** (`LedgerPass`) — one execution of the kernel loop inside a run. A ReAct run has one pass; plan-execute runs one pass per plan step.
- **Iteration** (`maxIterations`) — one model turn inside a pass: think, then act on the result. Limits count iterations summed across passes. *Retire:* "reasoning pass" or "turn" for a model turn.
- **Steering message** (`SteeringMessage`, `agent.steer()`, `RunHandle.steer`) — user input queued onto a live run and applied at the next iteration boundary. It is not guidance (the harness writes guidance) and not a chat turn (it joins the running run). *Retire:* "injected prompt", "interrupt message".
- **Steering queue** (`SteeringQueue`) — the bounded per-run list of steering messages not yet applied. Messages left when a run ends come back as `unconsumedSteering`.
- **Iteration boundary** — the point between two iterations where the kernel checks for stop requests, checkpoints and drains the steering queue. A steering message never lands before a pending tool result.
- **Step** (`ReasoningStep`) — the recorded observation of what happened in an iteration (thought, action, observation). *Not:* a plan step (call that a **plan step**).

### Runtime lifecycle

- **Lifecycle phase** (`LifecyclePhase`, core `Phase` string union) — one of the 12 ordered phases the runtime takes a run through: bootstrap, guardrail, cost-route, strategy-select, think, act, observe, verify, memory-flush, cost-track, audit, complete. Hooks attach here (`hooks.mdx`). The think/act/observe/verify lifecycle phases are the hook points around the kernel's iterations; the kernel's `act` and `verify` capabilities are the code that runs inside them. Docs name them "the act phase" (lifecycle hook) vs "the act capability" (kernel) when both appear. *Retire:* "12-phase engine" for the kernel; use "the run lifecycle (12 lifecycle phases)".
- **Background work** (`BackgroundWork`, core; added 2026-12-17, GH #382) — work a run starts but does not wait for, so the answer returns first: the memory flush of a moderate run and, when a `LearningPipeline` layer is provided, the learn capability's per-iteration write. It is registered with the agent's runtime and joined (with a time limit) by `agent.dispose()` before the runtime's layers close; a failure in it is reported as an `ErrorSwallowed` event. *Not:* the run itself, and not a sub-agent (child run). *Retire:* "fire-and-forget daemon" for this work.

### Harness

- **Harness** — everything that governs the model's work inside a run: strategy, kernel, context, tool surface, guards and gates, Reactive Intelligence, verification. Configured by `.withHarness()` and the domain withers. *Not:* the whole framework, and not the provider clients. *Retire:* "reasoning harness" (just "harness"), "meta-loop" in public text.
- **Harness hooks / tags** (`HarnessPipeline`) — the pipeline that lets builders observe and adjust harness behavior at named points. Public name: **harness hooks**. *Not:* the harness itself.

### Kernel

- **Kernel** (`packages/reasoning/src/kernel`, `reactKernel`, `KernelState`) — the one reasoning loop every strategy runs on. It repeats iterations until the exit gate ends the pass. There is one kernel; strategies configure it. *Retire:* "ReAct kernel" as a separate thing, "kernel" for the whole harness.
- **Kernel step** (`ThoughtKernel`) — the contract for one iteration: state in, state out. Custom kernels implement it. *Retire:* "a kernel" meaning one step; say "kernel step".
- **Kernel capability** (`kernel/capabilities/*`) — one of the ten things an iteration is built from: sense, comprehend, attend, recall, reason, decide, act, verify, reflect, learn. *Retire:* calling them "phases".
- **Kernel step function** (`KernelStepFn`; formerly the reasoning `Phase` type) — the function type for a pluggable piece of a kernel step.

### Strategy

- **Strategy** (`ReasoningStrategy`, `StrategyRegistry`) — the policy over the kernel: how many passes, in what shape: `reactive` (ReAct), `plan-execute-reflect`, `reflexion`, `tree-of-thought`, `adaptive` (routes among them), `blueprint`, and `direct` (single model call, no kernel loop). *Not:* a different loop; all strategies run the same kernel.

### Context and tools

- **Context profile** (`ContextProfile`, `CONTEXT_PROFILES`) — per-model-tier defaults for context and tools (local, mid, large, frontier).
- **Projection** (`project()`) — building the prompt for one iteration from run state. Public: "context assembly". *Retire:* "Projector" in public text.
- **Compaction** — shrinking older history when the window fills, leaving digests.
- **Tool surface** — the tools offered to the model on one iteration.
- **Tool disclosure** (`.withTools({ disclosure })`) — how the permitted tools are presented: `auto`, `all`, `discover`. Never changes what may run.
- **Tool schema allocator** (`allocateToolSchemas`) — the part of the harness that sizes the tool surface to `schemaBudget`.
- **Resource meter** (`.withHarness({ resourceMeter: true })`, `prompt.meter` harness hook; added 2026-12-15, opt-in, GH #329) — one short harness-written line (at most 25 tokens) at the end of the message tail each iteration: context used, iterations, tokens and time left, and whether the last model call hit the prompt cache. Builders replace or remove it through the `prompt.meter` hook. *Not:* guidance (guidance steers; the meter only reports budget state), and not the run-budget meter (`RunBudgetMeter`, the spend accounting it reads from).
- **Thin harness profile** (`thinHarness()`; added 2026-12-15, opt-in, GH #329) — a preset of harness mechanism switches that turns off the harness's default-on scaffolding (answer turn, parallel-call hint, input prefetch, todo auto-tick and refund, plan tool catalog, final-turn thinking), meant for frontier-class models. Spread into `.withHarness()`. *Not:* a context profile (per-tier context defaults) and not `HarnessProfile.lean()` (which switches capability layers such as memory and Reactive Intelligence off); the two compose.
- **Built-in tools / meta tools** (`META_TOOLS`) — built-in tools do work (file-read, web-search); meta tools steer the run itself (final-answer, todo, recall). *Retire:* "capability tools" (clashes with kernel capability).
- **Tool effect** (`ToolEffect`: `"read" | "write" | "destructive" | "unknown"`; added 2026-12-22, ratified F7) — the side-effect class declared on a tool definition and enforced at the policy/posture boundary (`ToolPolicyGate`, `ToolPosture`). *Not:* `riskLevel` (a legacy coarse severity hint).

### Guards and gates

- **Guard** (`Guard`) — a check inside the kernel that can block or redirect an action on an iteration (duplicate call, loop, tool policy).
- **Replaced call** (`ToolCallCompleted.replaced`, `ToolCallReplacedReason`; added 2026-12-10) — a tool call the model asked for that the harness answered itself instead of running the tool (duplicate replay or refusal, repetition guard, write-before-read, tool policy). Trace readers must not count it as a tool failure. *Not:* a call the tool itself refused (`notExecuted` without `replaced`).
- **Gate** — a decision point that can stop a run from progressing until a condition holds. Two public gates:
  - **Approval gate** — waits for a human to approve a risky action.
  - **Exit gate** — the single place that decides a pass is done and with what outcome (it reads open work, evidence and verification). *Retire:* "terminal gate", "terminal verify gate", "terminal decision" in public text.
- **Guardrails** (`GuardrailService`, `.withGuardrails()`) — safety checks on inputs and outputs (injection, PII, toxicity). *Not:* kernel guards.
- **Run envelope** (`RunEnvelope`) — the resolved, read-only settings a run carries (rails such as `posture`, required tools, focused tools). *Retire:* "envelope" alone (channels has `InboundEnvelope`; internal specs have `CompletionEnvelope`).
- **Run posture** (`RunPosture`) — the run's stance toward finishing (for example plan posture: the plan's rows are the deliverable). *Retire:* "posture" for sandbox or launch settings.
- **Run token** (`CORTEX_RUN_TOKEN`; added 2026-12-22, ratified F7) — a per-run, posture-scoped bearer token issued by Cortex for local control-plane operations during a run; delegated child runs receive attenuated tokens satisfying `child ⊆ parent`. *Not:* a long-lived user API key.
- **Model escalation** (`modelEscalation`, `ModelEscalationReason`; added 2026-12-23) — an opt-in, bounded move of a run from its configured model to a stronger same-provider model when entropy, stall or repeated empty-argument tool-call distress fires. Recorded as a `model-escalation` RunLedger entry and `TrustReceipt.modelEscalation`; never reverses. *Not:* the Arbitrator's `escalate` action, strategy switching, or provider fallback (failover on LLM errors).

### Reactive Intelligence

- **Reactive Intelligence (RI)** (`@reactive-agents/reactive-intelligence`) — the harness layer that watches signals during a run (entropy, progress) and intervenes (early stop, redirect, strategy switch). Its decision-maker is the **RI controller**. *Retire:* "RI dispatcher", "Actuators", bare "ICS" in public text (spell out once or drop).

### Quality

- **Verification** (`Verifier`) — checks the final output before the exit gate accepts it.
- **Judgment** (`JudgmentService`) — pluggable judges (rule, LLM, local model) that verification and evals call.
- **Grounding** (`judgeActionGrounding`) — whether a claimed result or action is backed by tool evidence from this run.
- **Learning evidence** (`evaluateLearningEvidence`, `LearningEvidence`; added 2026-12-17) — how the lift gate reads a learner (a mechanism that changes behavior from past runs: memory, calibration, skills). It is three separate numbers, each against a matched arm:
  - **target repair**: change on tasks of the failure class the learner saw;
  - **related-failure transfer**: change on tasks of related failure classes it did not see;
  - **held-out net change**: change on tasks it never saw (negative means harm).
  A **matched arm** is a control variant with the same search/retry budget as the learner and no failure traces or learned artifacts; the **matched-arm share** is the part of the learner's gain the matched arm also gets. A read with no tasks is *not measured*, never 0. *Not:* a lift claim or a gate decision.

### Observability

- **Events** (`EventBus`, `AgentEvent`) — the typed stream every layer publishes.
- **Trace** — the recorded event log of one run (JSONL), replayable.
- **Receipt** (`TrustReceipt`) — a signed summary of what a run did and why it ended.
- **Receipt states** (added 2027-01-02) — how a view labels what backs a Receipt's answer. The stored `verdict` values do not change; these are the labels builders and users read:
  - **Verified**: a deterministic check of the run passed (`checkVerdict: "verified"`). This is the only state that claims the result was checked.
  - **Tool-backed**: a calm view label for a clean run that used tools and was passed only by the heuristic verifier (`verdict: "partially-grounded"`, no deterministic check configured, no evidence gap; `isCleanToolBackedReceipt` in `@reactive-agents/ui-core`). It is not a verdict value and it does not claim the answer was checked.
  - **Partially grounded**: there is an evidence hole, or a deterministic check failed or did not verify.
  - **Ungrounded**: no tool evidence from the run backs the answer.
- **`rax diagnose`** — the command that explains a recorded run (`rax diagnose cause <run>`); `rax-diagnose` is the same tool as a standalone binary.

### Apps

- **Cortex** — the local studio app for building, chatting with and inspecting agents.
- **Cortex operation** (`CortexOp`; added 2026-12-22, ratified F7) — a single typed registry entry defining one Cortex control-plane capability (schemas, `ToolEffect`, approval/posture gate, handler), projected uniformly to HTTP, External MCP, `rax cortex` CLI, and Cortex chat. *Not:* a hand-duplicated per-transport endpoint.
- **Autonomic** (`BotHome`; added 2026-12-22, ratified F7) — a persistent autonomous agent entity with its own workspace, policy, and inbox. *Retire:* calling a trigger or scheduled job an "autonomic".
- **Reflex** (added 2026-12-22, ratified F7) — a zero-token stimulus-driven job (cron, webhook, watcher) bound to an Autonomic that wakes it only when deterministic filters pass. CLI migration: `rax autonomic` is aliased/migrated to `rax reflex` so **Autonomic = Bot, Reflex = Trigger** everywhere. *Not:* an Autonomic itself, or a polling LLM heartbeat.
- **Common aliases** (recorded 2026-12-23; docs, glossary and CLI help use them as search words only) — **Bot** → **Autonomic** (WHO: identity, `SOUL.md`, Home Chat, 4-tier memory, tool posture, budget, workers; ops `autonomic.*`, CLI `rax bot` / `rax cortex autonomic`). **Trigger** and **Automation** → **Reflex** (WHEN + WHAT: stimulus → 0-token gate → combinator → action prompt → delivery/wake bound to an Autonomic; ops `reflex.*`, CLI `rax reflex` / `rax cortex reflex`). `rax autonomic` is a deprecated alias of `rax reflex`. The `rax cortex` healer maps `bot` → `autonomic` and `trigger` / `automation` → `reflex`. Canonical terms stay Autonomic and Reflex in code and specs.
- **rax** — the command-line tool.

## Where each term is defined (interweaving rules)

1. **Public:** one page, `concepts/how-it-fits.mdx` (new, "How Reactive Agents fits together"), holds the picture above and the definitions; every other page links the first use of a term to its anchor. A short **glossary** page lists every term with a one-line definition and link. Skills get a "Terms" block that copies the glossary lines they use.
2. **Internal:** AGENTS.md gets a 10-line "Terms" block pointing here. Specs 08/09 and the harness north star use these terms and link here; their arc-level "exit gate" becomes "milestone gate".
3. **Code:** JSDoc on public exports uses these terms; no symbol renames in this pass except the decisions below.
4. **Check:** a docs gate fails on retired terms in public pages (list in the gate, with allowed exceptions such as changelog history).

## Owner decisions (ratified 2026-12-01)

1. **Tagline:** "An open-source TypeScript framework for building agents, built on a controllable, observable harness that runs reliably on local models and frontier APIs." The harness is the core idea, not the product's name.
2. **`Phase` clash:** the reasoning kernel `Phase` type is renamed `KernelStepFn`, with a deprecated `Phase` alias for one release; `Phase` then means only the 12 lifecycle phases.
3. **Arc "exit gate" in spec 08** becomes "milestone gate" (internal only).
4. **CLI spelling:** public docs use `rax diagnose` (the `rax` namespace); the `rax-diagnose` binary stays as an alias and is named once where installation is described.
5. **Reactive Intelligence:** on by default (`ReactiveAgentBuilder._enableReactiveIntelligence = true`, verified), labelled experimental because it is still evolving. Both stability.md and the npm README say: "on by default; experimental — its configuration and behavior may change between minor releases".
