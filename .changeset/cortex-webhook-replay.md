---
"@reactive-agents/cortex": minor
---

Webhook Reflex ingress gains replay protection: an optional `x-cortex-timestamp` header signed as `${timestamp}.${body}` with a 5-minute tolerance, HTTP 409 `replay` for a duplicate verified signature, and a `requireTimestamp` trigger option (default on for new signed webhooks in Reflex Studio). Existing body-only senders keep working.
