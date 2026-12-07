---
"@reactive-agents/observability": patch
"@reactive-agents/observe": patch
---

Bump the OpenTelemetry exporters to 0.221.0 and the SDK packages (resources, sdk-metrics, sdk-trace-base, sdk-trace-node) to 2.10.0 or newer. The installed `@opentelemetry/core` is now 2.10.0 or newer, which resolves GHSA-8988-4f7v-96qf (unbounded allocation parsing W3C Baggage; #309). OTLP export behavior is unchanged and no source changes were needed.
