---
"@reactive-agents/cortex": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/react": patch
"@reactive-agents/vue": patch
---

Three fixes to the receipt view shipped in 0.20.0.

- Cortex chat: the Receipt section no longer shows "Loading the receipt…" for a moment when a turn ends. The card from the turn's stream stays until the stored copy and its signature check arrive, and it is no longer built again when the turn's trace loads (that restart showed the loading line and read the receipt a third time).
- `ReceiptCard` (Svelte, React, Vue): the tools line reads right for one call. It now says "calls ok: 1, calls failed: 0", where it said "1 calls ok, 0 calls failed". The `callsOk` and `callsFailed` labels take a `{n}` slot for the number; a label without `{n}` still follows its number, as in 0.20.0. ui-core exports `countLabelParts` for a UI that draws the number in its own element.
- Cortex `GET /api/runs/:runId/receipt`: a run that exists and has no receipt answers 200 with `{ receipt: null, reason: "no-receipt" }`, where it answered 404. The browser console no longer logs an error for such a run. An unknown run id is still 404 (`run-not-found`).
