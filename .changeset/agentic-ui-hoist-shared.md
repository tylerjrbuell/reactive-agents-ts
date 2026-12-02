---
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/vue": patch
---

The Svelte and Vue drop-in blocks no longer carry their own copies of the shared block code. The default labels, icon set, context series colours, tooltip bubble and markdown decorate and sanitise pipeline live once in `@reactive-agents/ui-core` and both bindings import them. Public exports and rendered output are unchanged. One visible effect: the tooltip bubble state is now shared by every binding on a page, so two bindings mounted together no longer open two bubbles.
