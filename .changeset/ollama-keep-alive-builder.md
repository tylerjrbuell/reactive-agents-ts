---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`.withProvider("ollama", { keepAlive })` sets how long Ollama keeps the model loaded between calls (a duration such as `"30m"`, seconds, `0` to unload after each call, or a negative number to keep it loaded). Before this, only the provider layer accepted the setting, so builder users always got Ollama's 5-minute default and paid the model load time again after an idle gap. The value is sent on every Ollama request and is recorded in the run-started config as `builder.ollamaKeepAlive`. `createLightRuntime({ providerConfig: { keepAlive } })` accepts it too.

The default iteration cap (10 model calls per run when `.withMaxIterations()` is not called) is now defined in one place, so the engine config, durable resume and run telemetry cannot drift apart.
