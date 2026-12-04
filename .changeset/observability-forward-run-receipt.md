---
"@reactive-agents/observability": patch
---

The Cortex reporter now carries the `RunReceiptRecorded` event to Cortex ingest, so an externally reported run's receipt lands in Cortex and its receipt view shows it. The reporter redacts secrets (API keys, tokens, JWTs, PEM keys) from the receipt before it leaves the process and marks the event `redacted: true` when it changed anything, since a signed receipt no longer matches its signature. Other events are forwarded as before.
