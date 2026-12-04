---
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

A verifier verdict that failed only advisory checks (`verified: false`, severity `warn`) now reads as "Verified with warnings" (amber, never a failure) in the safety lane, the harness rows and the trace timeline title. New `verdictReadingOf` in ui-core; `reject`, `escalate` and events without severity keep today's reading.
