---
"@reactive-agents/cortex": patch
---

Lab import: an agent file's telemetry upload (`reactiveIntelligence.telemetry`) and Cortex URL (`observability.cortex`) are left out in every format (Agent Spec, plain AgentConfig, Lab config) and listed in the import's new `droppedTelemetry`, which the import notes show. Cortex never opts in, so a downloaded file cannot choose where your runs report.
