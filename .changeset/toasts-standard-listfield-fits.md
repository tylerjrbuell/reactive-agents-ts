---
"@reactive-agents/ui-core": minor
"@reactive-agents/svelte": minor
"@reactive-agents/react": minor
"@reactive-agents/vue": minor
"@reactive-agents/cortex": patch
---

Toasts follow the standard conventions, and `ListField` no longer overflows its container. The toast queue gains `pause()` and `resume()` (the time left on each countdown is kept), a `maxVisible` option (default 3; later toasts wait for a free slot and start their countdown when they show), `visibleToasts(list, max)` and `createPauseGate(queue)` (hover and focus hold the countdowns, and they resume only when neither holds). `Toaster` in the Svelte, React and Vue bindings pauses while the stack is hovered or focused, shows at most `maxVisible` toasts, keeps clear of the safe-area inset, spans the width with 16px margins at 640px or narrower, and slides out as well as in (no motion under `prefers-reduced-motion`). `ListField` uses a `minmax(0, 1fr)` grid track and a wrapping add row, so a long entry or a wide add row no longer pushes past the container. Cortex deletes its toast keep-clear machinery: the stack stays in the bottom-right corner and only Beacon lifts it above the prompt bar.
