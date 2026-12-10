---
"@reactive-agents/runtime": patch
---

Deprecate 16 agent config keys that change nothing. Each still parses, so no config breaks, and each now carries `@deprecated` JSDoc that says it has no effect and what to use instead:

- `reasoning.adaptive.learning`
- `reactiveIntelligence.entropy.enabled` (the entropy sensor runs whenever reactive intelligence is on), `entropy.trajectoryTracking`
- `reactiveIntelligence.controller.branching`, `controller.causalAttribution`, `controller.contextCompression` (it no longer compresses context; setting it alone still turns the controller on)
- `reactiveIntelligence.learning.skillSynthesis`, `learning.skillDir`
- `metaTools.findConfig.preferredScope`, `metaTools.pulseConfig.useLLMRecommendation`, `metaTools.recallConfig.maxEntries`, `recallConfig.maxTotalBytes`
- `circuitBreaker.halfOpenRequests` (half-open always lets one test request through)
- `gateway.webhooks[].events`, `gateway.heartbeat.policy` (use `gateway.policies.heartbeatPolicy`), `gateway.heartbeat.maxConsecutiveSkips` (the gateway forces a heartbeat after 6 skips)

The three gateway keys are marked on `GatewayOptions` (`.withGateway()`) too. A census test now fails if a runtime-declared key that changes nothing is left unmarked.
