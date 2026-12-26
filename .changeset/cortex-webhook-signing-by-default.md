---
"@reactive-agents/cortex": minor
---

Webhook Reflexes are signed by default. Creating one generates a random signing secret, sealed in the Cortex key store behind a `secretRef` (never in the trigger config, logs or events) and shown once in the UI with a copy button. `POST /api/triggers/webhook/:id` now answers 401 to an unsigned or badly signed request unless the Reflex explicitly opted in with `allowUnsigned`. An opted-in unsigned request is logged as "unsigned, accepted by opt-in", never as "verified and matched". Existing webhook Reflexes with no secret keep working only as an explicit opt-in, shown with an "Unsigned" chip. Added "Rotate secret" for a lost secret. Presets that set their own `secretRef` (Notion) are unchanged.
