---
"@reactive-agents/cortex": patch
"@reactive-agents/ui-core": patch
---

Cortex shows `free (local)` for zero-cost local runs on every remaining surface: the Runs toolbar totals (a zero-cost local run no longer makes a total partial), the desk run tooltip, and the chat session cost in the context meter and trace inspector. The Costs page notes when a sample mixes local and hosted models, since a zero-spend purpose, agent or day bucket cannot say which it was. Dismissing a paused chat turn now ends its run `stopped` at once, and a decided run that settles never stays `awaiting-approval` / `awaiting-interaction` until the next boot. The Cortex guides use the ontology's terms, and `AGENTS.md` documents the dev-stack trace-dir variables (`CORTEX_TRACE_DIR`, `REACTIVE_AGENTS_TRACE_DIR`) and the awaiting statuses.

ui-core: `SafetyEntry` gains `place` (`"before-first-iteration" | "during" | "after-last-iteration"`, type `SafetyPlace`) in the ontology's words; `phase` stays as a deprecated alias with the same values as before. New helper `safetyPlaceOfPhase`; `safetyPlaceLabel` reads `place` and still accepts an entry that only has `phase`.
