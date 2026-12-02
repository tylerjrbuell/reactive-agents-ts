---
"@reactive-agents/cortex": patch
---

Cortex drops two workarounds for framework behaviour that is now fixed. Direct chat turns publish an empty run id, so chat ingest files no run for them without a special case. `redactUrlSecrets` keeps `{{name}}` placeholders literal, so the export placeholder shield is gone. The boot sweep that closes old phantom chat runs stays for databases written before the fix.
