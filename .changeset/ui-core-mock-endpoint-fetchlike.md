---
"@reactive-agents/ui-core": patch
---

`mockAgentEndpoint` now has the `FetchLike` signature, so it can be passed straight to `connectRunStream`'s `fetchImpl` without a wrapper under strict function types.
