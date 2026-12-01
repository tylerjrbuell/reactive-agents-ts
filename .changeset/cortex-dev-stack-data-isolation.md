---
"@reactive-agents/cortex": patch
---

`dev-stack start` on a non-default port (or with `--isolated`) now uses a throwaway data directory that `stop` removes, so test and agent launches no longer write runs into your live Cortex database. The default port, or `--live`, keeps the live directory; `--live` off the default port prints a warning naming it.
