---
"@reactive-agents/observability": patch
---

The Cortex reporter's receipt redaction is documented as a secret-pattern denylist (API keys, bearer tokens and similar), not a privacy guarantee. Message text, tool arguments, tool results and steering text are forwarded unredacted, so point the reporter only at a Cortex you trust. Redaction behavior is unchanged; its internal walker no longer uses type casts.
