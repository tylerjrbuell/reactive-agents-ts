---
"@reactive-agents/cortex": patch
---

The Channel Hub route editor no longer offers the retired model-written acknowledgement. **Message comes from** is Narration (recommended) or Canned text, and the model-wait field is gone. A saved route that still uses the old `model` source opens as Narration, saving writes `narration`, and the Channels page shows a one-time, dismissible note saying so. Stored routes are not rewritten. The hub resolver no longer builds an `acknowledge` port, and the activity feed no longer records a model-ack fallback reason or latency; rows stored earlier keep their old wording.
