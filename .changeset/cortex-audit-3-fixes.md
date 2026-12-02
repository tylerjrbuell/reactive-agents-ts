---
"@reactive-agents/cortex": patch
"@reactive-agents/svelte": patch
---

Chat and UI polish from a real-browser audit. The `Composer` footer now wraps and its key hint clips on one line, so the Send button stays on screen at phone width; the Cortex chat header no longer clips its Trace button at 390px. `ApprovalCard` keeps the space between the tool name and its detail sentence. `Markdown` restores bullets, numbers and nested list styles under a CSS reset. `ConfigSection` sets `aria-controls` only while its panel is rendered. Cortex toasts now sit above the chat composer, repeated "Copied" toasts replace one another, a failed approve with an empty server error shows "Could not resume this run", and the strategy views use the real `--cortex-font-data` token.
