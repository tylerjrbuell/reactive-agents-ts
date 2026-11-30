---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

The rule that keeps an untrusted agent config from sending run data off your machine is now public, so apps that import configs use it instead of copying it:

- `dropUntrustedTelemetry(config, { allowTelemetry })` returns `{ config, droppedTelemetry }`: the config without `reactiveIntelligence.telemetry` (when it is `true`, enabled, or names an `endpoint`) and without an `observability.cortex` `url`.
- `telemetrySettingsLeavingMachine(config)` lists those settings without changing anything, for showing what a trusted file keeps.
- `readAgentFileValue(value, options)` reads an agent file you already parsed (Agent Spec or plain `AgentConfig`) with the same rules as `loadAgentFile`, so a plain config object from an upload loses its telemetry endpoint unless you pass `allowTelemetry`. Secrets resolve only from `options.env`.

`observability.telemetry` is kept in every mode: it feeds an in-process aggregator and sends nothing over the network.
