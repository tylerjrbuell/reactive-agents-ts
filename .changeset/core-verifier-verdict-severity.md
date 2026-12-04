---
"@reactive-agents/core": patch
---

`VerifierVerdictEmitted` carries an optional `severity` (`"pass" | "warn" | "reject" | "escalate"`): the worst severity among the verdict's checks. Each check carries the same optional `severity`. `verified: false` with `severity: "warn"` means verified with warnings, never gated; readers must not treat it as a failure. Both fields are absent on events from producers that predate them.
