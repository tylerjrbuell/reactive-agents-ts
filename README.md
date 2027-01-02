<div align="center">

<img src="./apps/docs/src/assets/logo-light.svg" alt="Reactive Agents" width="280" />

# Reactive Agents

**Build on a transparent harness that you can control and adapts to your use-case.**

An open-source TypeScript framework for building agents, powered by the **Catalyst Harness** alongside **Cortex**, **Autonomics**, and **Reflexes** (npm packages remain `reactive-agents` and `@reactive-agents/*`) — for local models and frontier APIs.

[![CI](https://github.com/tylerjrbuell/reactive-agents-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/tylerjrbuell/reactive-agents-ts/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/reactive-agents?logo=npm&label=npm&color=CB3837)](https://www.npmjs.com/package/reactive-agents)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Effect-TS](https://img.shields.io/badge/Effect--TS-3.x-7C3AED)](https://effect.website)
[![Bun](https://img.shields.io/badge/Bun%20%E2%89%A51.1.0%20recommended%20%7C%20Node%2022.5%2B-FBF0DF?logo=bun&logoColor=000000)](https://bun.sh)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/tylerjrbuell/reactive-agents-ts/pulls)
[![Open in GitHub Codespaces](https://img.shields.io/badge/Open%20in-Codespaces-black?logo=github)](https://codespaces.new/tylerjrbuell/reactive-agents-ts?quickstart=1)

[Documentation](https://docs.reactiveagents.dev/) · [Quick Start](#quick-start) · [How it compares](#how-it-compares) · [Cortex](#cortex-studio) · [Discussions](https://github.com/tylerjrbuell/reactive-agents-ts/discussions) · [Discord](https://discord.gg/Mp99vQam3Q)

</div>

---

## What's different about Reactive Agents

- **The same code runs on a local or a hosted model.** A 4B Ollama model or Claude, GPT or Gemini: only the model line changes. Per-model context profiles, tool-call healing ([`packages/tools/src/healing`](packages/tools/src/healing)), output verification and a single exit gate ([`terminate.ts`](packages/reasoning/src/kernel/loop/terminate.ts)) do the adapting. Measured evidence: [Model Reliability Matrix](https://docs.reactiveagents.dev/guides/model-reliability-matrix/) · [Third-Party Benchmarks (BFCL v4)](https://docs.reactiveagents.dev/guides/third-party-benchmarks/) · [Demo](apps/examples/src/demos/local-vs-frontier.ts).
- **A receipt for every run.** Each run returns a record of what it used and did (tools called, deliverables, what the harness changed, how it ended) with a verdict on its evidence trail. Ed25519 signing is off by default: add `.withReceiptSigning({ privateKeyJwk })` or set `RA_RECEIPT_KEY`. [Receipt schema](packages/core/src/types/receipt.ts).
- **Failed runs explain themselves.** Every run writes a trace: `rax diagnose cause <runId>` names why it failed, `rax diagnose attribute <runId>` separates harness vs. model fault, and `rax diagnose lint <trace-file-or-dir>` checks 14 zero-token trace invariant rules. Each of the 12 lifecycle phases of a run ([`packages/runtime/src/engine`](packages/runtime/src/engine)) has `before`, `after` and `on-error` hooks, and replay re-runs a trace with tool results held fixed (model calls stay live). [rax diagnose](https://docs.reactiveagents.dev/reference/cli/diagnose/) · [Snapshot & replay](https://docs.reactiveagents.dev/features/snapshot-replay/).
- **Runs can survive a crash.** Opt in with `.withDurableRuns()`: the run checkpoints each step and a fresh process resumes it. [Durable execution](https://docs.reactiveagents.dev/guides/durable-execution/) · [demo](apps/examples/src/demos/durable-resume.ts).
- **Quiet and private by default.** No telemetry unless you opt in (`DO_NOT_TRACK` always wins), and output is quiet when piped. Memory, guardrails, cost routing and durability run only when you add them with a `.with*()` call ([builder](packages/runtime/src/builder.ts)). Reactive Intelligence, the harness layer that watches entropy and progress signals and intervenes, is on by default (experimental) and sends no data anywhere. [Observability](https://docs.reactiveagents.dev/features/observability/).
- **A local studio, no hosted dashboard.** Cortex shows runs live, lets you inspect traces and build agents, all on your machine. [Cortex docs](https://docs.reactiveagents.dev/features/cortex/).

|                              |                                                                  |
| ---------------------------- | ---------------------------------------------------------------- |
| **9 LLM providers**          | Anthropic, OpenAI, Gemini, Groq, xAI, Amazon Bedrock (Claude), Ollama (local), LiteLLM (40+ models), Test; plus a bridge for any Vercel AI SDK model |
| **8 reasoning strategies**   | ReAct, Blueprint, Reflexion, Plan-Execute, Tree-of-Thought, Adaptive, Direct, Code-Action (@experimental) |
| **20,700+ tests**             | Rounded-down count from a full-suite run (`bun test`) |
| **Effect-TS end to end**     | Schema-validated boundaries and tagged errors; a shrink-only CI ratchet drains the remaining string throws |

<div align="center">

<img src="apps/docs/src/assets/local-vs-frontier.gif" alt="The same Reactive Agents code investigating an incident with two tools and recommending a fix — completing on a local 4B Ollama model and on Claude, only the provider/model line changes" width="820" />

<em>The same agent investigates an incident with two tools and recommends a fix, on a 4B local model and on Claude. Only the model line changes. <a href="apps/examples/src/demos/local-vs-frontier.ts">Demo source</a> · <a href="apps/docs/src/assets/durable-resume.gif">crash-and-resume demo</a>.</em>

</div>

## Quick Start

Install and run your first agent in 5 minutes. [Bun](https://bun.sh) (recommended) or Node.js 22.5+, same code on both.

**1. Create a project.** With Bun:

```bash
mkdir my-agent && cd my-agent
bun init -y
bun add reactive-agents @anthropic-ai/sdk
```

Or with Node.js 22.5+:

```bash
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module    # the example uses top-level await
npm install reactive-agents @anthropic-ai/sdk
npm install -D tsx typescript
```

Provider SDKs are optional peer dependencies, so install the one you use ([which SDK](https://docs.reactiveagents.dev/guides/installation/#optional-provider-sdks--opentelemetry)).

**2. Set a key.** No key? Run `ollama pull qwen3:4b`, add the `ollama` package (`bun add ollama` or `npm install ollama`), and use `provider: 'ollama'`, `model: 'qwen3:4b'` below instead.

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

**3. Save this as `index.ts`:**

```typescript
import { createAgent } from 'reactive-agents'

const agent = await createAgent({
  name: 'assistant',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
})

const result = await agent.run('Explain quantum entanglement')
console.log(result.output)
const { duration, cost, tokensUsed, stepsCount } = result.metadata
console.log({ duration, cost, tokensUsed, stepsCount })
```

**4. Run it:** `bun run index.ts` on Bun, `npx tsx index.ts` on Node.

No Effect knowledge needed for the basics. `effect` is a peer dependency; if you import from `effect` yourself, add it with `bun add effect`. Next: [Quickstart guide](https://docs.reactiveagents.dev/guides/quickstart/) · [Installation and environment variables](https://docs.reactiveagents.dev/guides/installation/) · [Your first agent](https://docs.reactiveagents.dev/guides/your-first-agent/).

### A tool-using agent on a local model

Capabilities are opt-in, one `.with*()` call at a time. This one needs the `ollama` package. To run it on `anthropic`, `openai` or `gemini`, change the provider and model lines and install that provider's SDK:

```typescript
import { ReactiveAgents, defineTool } from 'reactive-agents'
import { Schema } from 'effect'

const lookupOrder = defineTool({
    name: 'lookup_order',
    description: 'Look up the shipping status of an order',
    input: Schema.Struct({ orderId: Schema.String }),
    // args is typed as { orderId: string }
    handler: async (args) => `Order ${args.orderId}: shipped, arriving Thursday`,
})

const agent = await ReactiveAgents.create()
    .withProvider('ollama')
    .withModel('qwen3:4b')
    .withReasoning()
    .withTools({ tools: [lookupOrder] })
    .build()

const result = await agent.run('Where is order 1042?')
console.log(result.output)
```

`createAgent(config)` and the fluent builder are the same API in two syntaxes. Full reference: [builder API](https://docs.reactiveagents.dev/reference/builder-api/) · [configuration](https://docs.reactiveagents.dev/reference/configuration/) · [cheatsheet](https://docs.reactiveagents.dev/reference/cheatsheet/).

## How it compares

Reactive Agents focuses on reliability across model tiers, evidence for every run, traces you can diagnose, and capabilities that are all opt-in. It is not a feature-count contest: token streaming, tool calling, and multi-agent orchestration are table stakes in this space. Side-by-side write-ups, dated, corrections welcome: [vs Vercel AI SDK](https://docs.reactiveagents.dev/guides/reactive-agents-vs-vercel-ai-sdk/) · [vs LangGraph](https://docs.reactiveagents.dev/guides/reactive-agents-vs-langgraph/) · [vs Mastra](https://docs.reactiveagents.dev/guides/reactive-agents-vs-mastra/) · [vs agent SDKs](https://docs.reactiveagents.dev/guides/reactive-agents-vs-agent-sdks/) · [migrating from LangChain](https://docs.reactiveagents.dev/guides/migrating-from-langchain/).

## Cortex Studio

**Cortex** is the local-first glass-box studio for Reactive Agents and the **Catalyst Harness**: live Chat + Inspector (context breakdown, entropy trajectory, `RunAssessment`, `Receipt`, and `rax diagnose` traces), persistent **Autonomics & Reflexes** with zero-token stimulus gating, live user and parent→subagent steering with history-preserving subagent continuity, first-class background processes, unified `@reactive-agents/eval` suites, and an opt-in External Cortex MCP Server (`rax cortex --mcp`). Start it with `.withCortex()` or `rax run --cortex`; standalone: `bun add @reactive-agents/cortex`, then `rax cortex`.

<div align="center">
  <img src="apps/docs/public/screens/cortex/chat-inspector-studio--crop.webp" alt="Cortex Chat view with the right-hand Inspector open alongside a tool-calling conversation. Cropped to show: The Chat thread side by side with the live Inspector panel." width="800" />
  <p><em>Glass-Box Studio: multi-turn Chat paired with the live Inspector and its Context, Steps, Trace, Receipt and Ledger tabs. <a href="https://docs.reactiveagents.dev/features/cortex/">Cortex Studio showcase</a> · <a href="https://docs.reactiveagents.dev/features/cortex/autonomics-and-reflexes/">Autonomics &amp; Reflexes</a>.</em></p>
</div>

<div align="center">
  <img src="apps/docs/public/screens/cortex/run-cause--crop.webp" alt="Cortex run view for a run that hit its iteration limit, with the Why it ended card open: cause, what to try, decisive steps, and the trace below." width="800" />
  <p><em>The run view's Why it ended card: the cause, who is at fault, what to try, and the steps that decided it.</em></p>
</div>

## Learn more

Everything else lives on the [documentation site](https://docs.reactiveagents.dev/):

- **Packages and architecture:** [modular install (package list)](https://docs.reactiveagents.dev/guides/installation/#modular-install) · [`packages/`](packages) (each package has its own README) · [how it fits together (terms)](https://docs.reactiveagents.dev/concepts/how-it-fits/) · [architecture](https://docs.reactiveagents.dev/concepts/architecture/) · [run lifecycle and hooks](https://docs.reactiveagents.dev/guides/hooks/) · [composable kernel](https://docs.reactiveagents.dev/concepts/composable-kernel/)
- **Models and reasoning:** [LLM providers](https://docs.reactiveagents.dev/features/llm-providers/) · [local models](https://docs.reactiveagents.dev/guides/local-models/) · [per-model reliability matrix](https://docs.reactiveagents.dev/guides/model-reliability-matrix/) · [choosing a strategy](https://docs.reactiveagents.dev/guides/choosing-strategies/) · [context engineering](https://docs.reactiveagents.dev/guides/context-engineering/)
- **Tools and memory:** [custom tools](https://docs.reactiveagents.dev/guides/tools/custom-tools/) · [MCP](https://docs.reactiveagents.dev/guides/tools/mcp-tools/) · [sub-agents](https://docs.reactiveagents.dev/guides/sub-agents/) · [memory](https://docs.reactiveagents.dev/guides/memory/)
- **Running in production:** [guardrails](https://docs.reactiveagents.dev/guides/guardrails/) · [verification](https://docs.reactiveagents.dev/features/verification/) · [cost](https://docs.reactiveagents.dev/features/cost-tracking/) · [judgment layer](https://docs.reactiveagents.dev/features/judgment-layer/) · [process model](https://docs.reactiveagents.dev/features/process-model/) · [gateway](https://docs.reactiveagents.dev/features/gateway/) · [production checklist](https://docs.reactiveagents.dev/guides/production-checklist/)
- **Building apps:** [streaming](https://docs.reactiveagents.dev/features/streaming/) · [chat and sessions](https://docs.reactiveagents.dev/cookbook/chat-and-sessions/) · [composition](https://docs.reactiveagents.dev/cookbook/composition-recipes/) · [multi-agent](https://docs.reactiveagents.dev/cookbook/multi-agent-patterns/) · [A2A](https://docs.reactiveagents.dev/features/a2a-protocol/) · [web UI (React, Vue, Svelte)](https://docs.reactiveagents.dev/guides/web-integration/) · [testing](https://docs.reactiveagents.dev/cookbook/testing-agents/)
- **Tooling:** [`rax` CLI](https://docs.reactiveagents.dev/reference/cli/) · [observability](https://docs.reactiveagents.dev/features/observability/) · [examples](https://docs.reactiveagents.dev/guides/examples/)
- **Versioning:** pre-1.0, so minor releases may break things. Each break is listed in the [changelog](CHANGELOG.md) and [What's New](https://docs.reactiveagents.dev/guides/whats-new/) with migration notes; [stability tiers](https://docs.reactiveagents.dev/reference/stability/) say which surfaces are safest. Roadmap: [`ROADMAP.md`](./ROADMAP.md).

## Community

- **GitHub Discussions:** [ask questions and share what you build](https://github.com/tylerjrbuell/reactive-agents-ts/discussions)
- **Discord:** [community chat](https://discord.gg/Mp99vQam3Q)
- **Newsletter:** the sign-up form is at the end of every [docs page](https://docs.reactiveagents.dev/) (double opt-in)
- **GitHub:** [Issues](https://github.com/tylerjrbuell/reactive-agents-ts/issues) · security reports go privately to a [Security Advisory](https://github.com/tylerjrbuell/reactive-agents-ts/security/advisories/new)
- **Contributing:** start with [`CONTRIBUTING.md`](CONTRIBUTING.md) and the [contributing guide](https://docs.reactiveagents.dev/guides/contributing/)

```bash
bun install              # Install dependencies
bun test                 # Run full test suite (20,700+ tests / 3,300+ files)
bun run build            # Build all packages
```

**Used by:** Reactive Agents is in early access. Using it in production or research? [Open a PR](https://github.com/tylerjrbuell/reactive-agents-ts/edit/main/README.md) adding your name, or say hi in [Discussions](https://github.com/tylerjrbuell/reactive-agents-ts/discussions).

<!-- BEGIN-USED-BY -->
*Your team here.*
<!-- END-USED-BY -->

<a href="https://github.com/tylerjrbuell/reactive-agents-ts/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=tylerjrbuell/reactive-agents-ts" alt="Contributors" />
</a>

## License

MIT
