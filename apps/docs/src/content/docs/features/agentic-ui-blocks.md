---
title: Drop-in UI Blocks
type: explanation
stability: unstable
description: >-
  Overview of the drop-in agentic UI blocks: headless rules in
  @reactive-agents/ui-core and Svelte 5, React and Vue components for the chat
  composer, lists, toasts, approval and question cards, the config form shell,
  context-window views and markdown.
sidebar:
  order: 16
topic: web-ui
related:
  - features/agentic-ui-composer
  - features/agentic-ui-lists-toasts
  - features/agentic-ui-cards-config
  - features/agentic-ui-core
---

The UI blocks follow one split across the framework: headless rules in `@reactive-agents/ui-core`, thin components on top. The Svelte 5 components live in `@reactive-agents/svelte/components`. They share `@reactive-agents/svelte/styles.css`, the `--ra-*` variables, string icon ids and the `icons` registry with `ContinueStopped` and `ControlButton`. The same blocks ship for [React](/features/agentic-ui-react-blocks/) and [Vue](/features/agentic-ui-vue-blocks/), with the same props, labels, `data-ra-*` hooks and aria attributes.

Looking for the whole frontend picture (bindings, components, core, status)? Start at [Frontend & UI](/features/frontend-and-ui/).

## Pick a block

| You want | Page |
|---|---|
| A chat input with send, queue and stop, file drop and paste, and slash commands (`Composer`, `SlashMenu`, `createComposer`) | [Composer and Slash Menu](/features/agentic-ui-composer/) |
| Windowed long lists, tooltips and toasts (`VirtualList`, `Tooltip`, `use:tooltip`, `Toaster`, `createToaster`) | [Lists, Tooltips and Toasts](/features/agentic-ui-lists-toasts/) |
| Tool-approval and question cards, and a settings form shell (`ApprovalCard`, `QuestionCard`, `ConfigSection`, `FieldRow`, `ListField`) | [Approval and Question Cards, Config Shell](/features/agentic-ui-cards-config/) |
| A card for the trust receipt of a finished run: verdict, tools, interventions, signature state (`ReceiptCard`) | [`ReceiptCard`](/features/agentic-ui-cards-config/#receiptcard) |
| Run state, run controls, the protocol the blocks sit on | [Agentic UI Core](/features/agentic-ui-core/) |
| The context gauge, chart and findings, and the optional `Markdown` component | [Context Window Views and Markdown](/features/agentic-ui-context-and-markdown/) |

## What's Next

- [Composer and Slash Menu](/features/agentic-ui-composer/): start here for a chat UI
- [Agentic UI Core](/features/agentic-ui-core/): the protocol, run state and the other Svelte blocks
- [Web Integration](/guides/web-integration/): React, Vue and Svelte bindings
