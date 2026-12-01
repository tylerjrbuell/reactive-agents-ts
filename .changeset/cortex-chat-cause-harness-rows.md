---
"@reactive-agents/cortex": minor
---

The chat inspector now shows the run view's "Why it ended" card for the selected turn (headline, next steps, decisive steps linked to the trace and "Inspect call"), and the Timeline gains a default-on `Harness` filter with labelled rows for repeated tool failures (one row with a count), recovery redirects, early stops such as `dispatcher_early_stop`, loop guards, dropped tool calls, and grounding and verifier verdicts, each with a one-line reason, in both the run view and chat. A run like a Notion page-create that failed twice, was redirected and stopped early is now readable without opening the raw JSON.
