---
"@reactive-agents/gateway": patch
---

Filter incoming webhook requests against `WebhookConfig.events` in `WebhookService.handleRequestOutcome` (returning a non-error `filtered` outcome and HTTP 202 on ingress).
