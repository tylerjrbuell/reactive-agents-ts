# @reactive-agents/vue

> Vue 3 composables that stream a Reactive Agents run into reactive refs, token by token, from a Server-Sent Events endpoint.

[![npm](https://img.shields.io/npm/v/@reactive-agents/vue?color=CB3837&logo=npm)](https://www.npmjs.com/package/@reactive-agents/vue)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/guides/web-integration/)

> **Stability:** unstable. The SSE event contract may change in a minor release. Pin a version.

## Install

```bash
bun add @reactive-agents/vue
# or: npm install @reactive-agents/vue
```

## Usage

Server, any route that returns the agent stream as SSE:

```ts
import { ReactiveAgents, AgentStream } from "reactive-agents";

export async function POST(req: Request) {
  const { prompt } = await req.json();
  const agent = await ReactiveAgents.create().withProvider("anthropic").withTools().build();
  return AgentStream.toSSE(agent.runStream(prompt));
}
```

Client:

```vue
<script setup lang="ts">
import { useAgentStream } from "@reactive-agents/vue";
const { text, status, error, run } = useAgentStream("/api/agent");
</script>

<template>
  <button @click="run('Explain quantum computing')">Ask</button>
  <p style="white-space: pre-wrap">{{ text }}</p>
  <span v-if="status === 'streaming'">●</span>
  <p v-if="error" style="color: red">{{ error }}</p>
</template>
```

## API

| Export | Use it when |
|---|---|
| `useAgentStream(endpoint, requestInit?)` | You stream text. Returns readonly refs `{ text, events, status, error, output }` plus `run(prompt, body?)` and `cancel()`. `status` is `"idle" \| "streaming" \| "completed" \| "error"`. |
| `useAgent(endpoint, requestInit?)` | You want a one-shot call. Returns `{ output, loading, error }` plus `run(prompt, body?)`. |
| `useStructuredObject(endpoint, requestInit?)` | You render a JSON object as it streams. Returns `{ object, text, status, error, run, cancel }`. |
| `useRun({ endpoint, fetchImpl?, objectMode?, auto?, attach? })` | You drive a resumable run. Returns a read-only `state` ref (status, text, output, `pendingApproval`, `pendingInteraction`, cost, events) plus `run(prompt, body?)`, `cancel()` and `reattach(runId, cursor?)`. `auto` and `attach` start after mount; the stream is aborted on unmount. |
| `useResumableRun({ endpoint, runId, cursor?, fetchImpl?, objectMode? })` | You reattach to a durable run after a reload. Same return as `useRun`. |
| `useInteractions({ interactionEndpoint, fetchImpl? })` | You answer a pending question. Returns `respond(runId, interactionId, value)` plus `pending` and `error` refs. |
| `respondToInteraction`, `decideApproval` | You answer a question or an approval gate yourself (re-exported from `@reactive-agents/ui-core`). |
| `useTaskInbox({ endpoint, fetchImpl?, pollMs? })` | You list the user's durable runs. Returns `runs`, `loading` and `error` refs plus `refresh()`. |
| `useRunCost(state)`, `useRunSteps(state)` | You show a cost meter or a step timeline. Each takes the `state` ref (or a getter) and returns a computed ref. |
| `parsePartialObject(buf)` | You parse a streaming JSON prefix yourself. |
| `formatCost`, `formatTokens`, `statusOfRun`, `statusOfTurn` | You show cost, tokens or run status with the shared display vocabulary (re-exported from `@reactive-agents/ui-core`). |
| `AgentStreamEvent`, `AgentHookState` | You need the types. |

## Drop-in blocks

`@reactive-agents/vue/components` is the same block set as `@reactive-agents/svelte/components` and `@reactive-agents/react/components`, built on the same `@reactive-agents/ui-core` view models: durable-run control (`ContinueStopped`, `ControlButton`), `Composer` and `SlashMenu`, `ApprovalCard` and `QuestionCard`, `ConfigSection`, `FieldRow`, `ListField`, `VirtualList`, `Tooltip` / `vTooltip`, `Toaster`, and the context blocks (`ContextGauge`, `ContextChart`, `ContextAttribution`, `ContextFindings`). The blocks own no store and make no request: you pass state and callbacks.

```vue
<script setup lang="ts">
import "@reactive-agents/vue/styles.css"; // import once: the --ra-* tokens, light and dark, plus the block rules
import { createComposer } from "@reactive-agents/ui-core";
import { Composer, ApprovalCard, Toaster, createToaster } from "@reactive-agents/vue/components";

const composer = createComposer({ commands: [{ name: "clear", summary: "Clear the chat" }], onSend: (text) => send(text) });
const toaster = createToaster();
</script>

<template>
  <Composer :composer="composer" />
  <ApprovalCard :approval="approval" @approve="approve" @deny="deny" @hide="hide" />
  <Toaster :toaster="toaster" />
</template>
```

Prop names, `labels`, `data-ra-*` hooks, roles and aria attributes match the Svelte blocks. Svelte callbacks are emits, snippets are slots, and `Composer` takes `v-model`. Theme by setting the `--ra-*` variables (documented at the top of `styles.css`; `[data-ra-theme="dark"]` or a `.dark` ancestor switches the dark set). Icons are string ids: pass `icons` to one block or call `provideIconRegistry` for a subtree.

`Markdown` lives on the optional `@reactive-agents/vue/markdown` subpath so apps that render no markdown install and bundle nothing extra. Install `marked` and `dompurify` (optional peer dependencies) to use it. Sanitising is always on: scripts, images, frames, forms, `style`/`class`/`on*` attributes and non-http(s)/mailto links never reach the page, and display math renders only through a `math` function you pass.

Full guide: [Agentic UI Vue blocks](https://docs.reactiveagents.dev/features/agentic-ui-vue-blocks/).

## Documentation

- [Web integration guide](https://docs.reactiveagents.dev/guides/web-integration/)
- [Agentic UI core](https://docs.reactiveagents.dev/features/agentic-ui-core/)

## Runtime

Vue 3.2 or later (`vue >= 3.2.0`) in the browser. Server code that builds the agent needs Bun >= 1.1.0 (recommended) or Node.js 22.5+.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
