---
"@reactive-agents/cortex": patch
---

Cortex now uses the framework's URL secret rule (`redactUrlSecrets` from `@reactive-agents/runtime`) for its exports and stored prompt snapshots, and checks chat extra directories at request time with the framework's `validateAdditionalRoots`, so a bad entry fails the request that set it with the framework's message. Cortex's own copy of the URL rule is gone. A stored prompt snapshot now keeps a credential query parameter as `{{secret.URL_SECRET}}` instead of dropping it.
