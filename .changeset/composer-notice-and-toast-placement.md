---
"@reactive-agents/ui-core": minor
"@reactive-agents/svelte": minor
"@reactive-agents/react": minor
"@reactive-agents/vue": minor
"@reactive-agents/cortex": patch
---

Composer feedback no longer covers Send, and toasts can sit at the top.

- ui-core: `createComposerNotice()` is a headless store for one slim message tied to the composer (message, optional action such as Restore, auto-clear, newest replaces the older). `visibleToasts` now lets sticky toasts (no timeout, such as an approval prompt) and errors show at once; only timed toasts wait behind `maxVisible`.
- svelte, react, vue: new `ComposerNotice` strip (`role="status"`, keyboard-reachable action and dismiss, no animation under reduced motion). `Toaster` takes `vertical="top"` and `top` (px) to pin the stack under the top edge, with the safe-area inset. The `Composer` key hints hide below 520px instead of clipping to a lone "/".
- cortex: "Draft replaced - Restore", "Prompt saved" and the applied-configuration note render as a strip on the chat composer instead of global toasts; other toasts on `/chat` appear top-right under the header.
