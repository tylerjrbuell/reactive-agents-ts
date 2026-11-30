---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

The `reactive-agents` package now exports the types `WithProviderOptions` (the second argument of `.withProvider()`), `ServeMcpRunOptions` (`serveMCP()`'s `maxConcurrentRuns` and `onError`) and `RunSignalOption` (`run(input, { signal })`). `@reactive-agents/runtime` now exports `RunSignalOption` as well.
